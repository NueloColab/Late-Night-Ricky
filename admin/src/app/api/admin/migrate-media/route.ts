import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { sqlClient } from '@/lib/db';
import { getSessionUser } from '@/lib/auth';
import { ownStorageReady, putOwn, mimeFor } from '@/lib/storage';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

// One-off tool: moves every Cloudinary file this site uses into our own storage, then points the
// database at the new copies. Safe to run again and again. Nothing is deleted, and ?undo=1 puts
// the old addresses back.
//   GET /api/admin/migrate-media            find and copy (no database changes to content)
//   GET /api/admin/migrate-media?rewrite=1  also switch the database to the copies that are done
//   GET /api/admin/migrate-media?retry=1    try failed copies again
//   GET /api/admin/migrate-media?undo=1     put the Cloudinary addresses back

const URL_RE = /https:\/\/res\.cloudinary\.com\/dfllse3az\/[^\s"'\\<>)]+/g;
const TYPES = ['text', 'character varying', 'json', 'jsonb'];
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

async function allowed(request: Request): Promise<boolean> {
  const key = process.env.MEDIA_MIGRATE_KEY;
  const given = new URL(request.url).searchParams.get('key');
  if (key && given && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key))) return true;
  return !!(await getSessionUser());
}

async function columns() {
  const rows = await sqlClient.unsafe(
    `select table_name, column_name, data_type from information_schema.columns
     where table_schema = 'public' and data_type = any($1) and table_name <> 'media_migrations'`,
    [TYPES] as any,
  );
  return rows as unknown as { table_name: string; column_name: string; data_type: string }[];
}

function targetPath(from: string): string {
  const after = from.split('/upload/')[1] || from.replace(/^https:\/\/[^/]+\//, '');
  const clean = decodeURIComponent(after.split('?')[0]).replace(/^v\d+\//, '').replace(/\/v\d+\//, '/').replace(/[^\w.\-/]+/g, '_');
  const hash = crypto.createHash('sha1').update(from).digest('hex').slice(0, 6);
  const m = /^(.*?)(\.[a-z0-9]{2,5})?$/i.exec(clean)!;
  return `lnr/migrated/${m[1]}-${hash}${m[2] || ''}`;
}

export async function GET(request: Request) {
  if (!(await allowed(request))) return NextResponse.json({ error: 'Not allowed' }, { status: 401 });
  const q = new URL(request.url).searchParams;
  const started = Date.now();
  try {
    await sqlClient.unsafe(`create table if not exists media_migrations (
      from_url text primary key, to_url text, status text not null default 'pending', error text,
      bytes bigint, rewritten boolean not null default false, updated_at timestamptz default now())`);
    const cols = await columns();

    if (q.get('undo') === '1') {
      const done = (await sqlClient.unsafe(`select from_url, to_url from media_migrations where rewritten = true`)) as any[];
      let changed = 0;
      for (const d of done) {
        for (const c of cols) {
          const cast = c.data_type === 'character varying' ? 'varchar' : c.data_type;
          const r = await sqlClient.unsafe(
            `update ${ident(c.table_name)} set ${ident(c.column_name)} = replace(${ident(c.column_name)}::text, $1, $2)::${cast}
             where position($1 in ${ident(c.column_name)}::text) > 0`, [d.to_url, d.from_url] as any);
          changed += r.count || 0;
        }
        await sqlClient.unsafe(`update media_migrations set rewritten = false where from_url = $1`, [d.from_url] as any);
      }
      return NextResponse.json({ undone: done.length, rowsChanged: changed });
    }

    const summary = async (extra: Record<string, unknown> = {}) => {
      const totals = (await sqlClient.unsafe(`select status, rewritten, count(*)::int as n, coalesce(sum(bytes),0)::bigint as bytes from media_migrations group by 1, 2`)) as any[];
      const failed = (await sqlClient.unsafe(`select from_url, error from media_migrations where status = 'failed' limit 50`)) as any[];
      return NextResponse.json({ ...extra, totals, failed, seconds: Math.round((Date.now() - started) / 1000) });
    };
    // Quick look only: no copying, no changes
    if (q.get('status') === '1') return summary();
    // Check that every copy actually opens from our storage
    if (q.get('verify') === '1') {
      const done = (await sqlClient.unsafe(`select from_url, to_url from media_migrations where status = 'done'`)) as any[];
      const bad: any[] = [];
      for (let i = 0; i < done.length; i += 20) {
        await Promise.all(done.slice(i, i + 20).map(async (d: any) => {
          try {
            const r = await fetch(d.to_url, { method: 'HEAD', cache: 'no-store' });
            if (!r.ok) bad.push({ to: d.to_url, status: r.status });
          } catch (e: any) { bad.push({ to: d.to_url, status: String(e?.message || e) }); }
        }));
      }
      return summary({ checked: done.length, notOpening: bad.length, bad: bad.slice(0, 20), sample: done.slice(0, 2).map((d: any) => d.to_url) });
    }
    const budget = Math.min(Math.max(Number(q.get('budget')) || 35, 5), 220) * 1000;

    // 1. Find every Cloudinary address in the database
    const found = new Set<string>();
    const hot: typeof cols = [];
    for (const c of cols) {
      const rows = (await sqlClient.unsafe(
        `select ${ident(c.column_name)}::text as v from ${ident(c.table_name)}
         where position('res.cloudinary.com/dfllse3az/' in ${ident(c.column_name)}::text) > 0`)) as any[];
      if (rows.length) hot.push(c);
      for (const r of rows) for (const u of String(r.v).match(URL_RE) || []) found.add(u.replace(/[.,;]+$/, ''));
    }
    const known = new Set(((await sqlClient.unsafe(`select from_url from media_migrations`)) as any[]).map((r) => r.from_url));
    for (const u of Array.from(found)) {
      if (!known.has(u)) await sqlClient.unsafe(`insert into media_migrations (from_url) values ($1) on conflict do nothing`, [u] as any);
    }

    // 2. Copy what has not been copied yet
    if (!ownStorageReady()) return NextResponse.json({ error: 'Own storage is not connected', found: found.size }, { status: 400 });
    if (q.get('retry') === '1') await sqlClient.unsafe(`update media_migrations set status = 'pending', error = null where status = 'failed'`);
    const pending = (await sqlClient.unsafe(`select from_url from media_migrations where status = 'pending'`)) as any[];
    let copied = 0;
    for (const p of pending) {
      if (Date.now() - started > budget) break;
      const from = p.from_url as string;
      try {
        const res = await fetch(from, { cache: 'no-store' });
        if (!res.ok) throw new Error(`Download failed (${res.status})`);
        const type = (res.headers.get('content-type') || '').split(';')[0] || mimeFor(from);
        const buf = Buffer.from(await res.arrayBuffer());
        const to = await putOwn(targetPath(from), buf, type);
        await sqlClient.unsafe(`update media_migrations set to_url = $2, status = 'done', bytes = $3, error = null, updated_at = now() where from_url = $1`, [from, to, buf.length] as any);
        copied++;
      } catch (e: any) {
        await sqlClient.unsafe(`update media_migrations set status = 'failed', error = $2, updated_at = now() where from_url = $1`, [from, String(e?.message || e)] as any);
      }
    }

    // 3. Point the database at the copies (only when asked)
    let rowsChanged = 0;
    let switched = 0;
    if (q.get('rewrite') === '1') {
      const done = (await sqlClient.unsafe(
        `select from_url, to_url from media_migrations where status = 'done' and rewritten = false order by length(from_url) desc`)) as any[];
      for (const d of done) {
        if (Date.now() - started > budget + 20000) break;
        for (const c of hot) {
          const cast = c.data_type === 'character varying' ? 'varchar' : c.data_type;
          const r = await sqlClient.unsafe(
            `update ${ident(c.table_name)} set ${ident(c.column_name)} = replace(${ident(c.column_name)}::text, $1, $2)::${cast}
             where position($1 in ${ident(c.column_name)}::text) > 0`, [d.from_url, d.to_url] as any);
          rowsChanged += r.count || 0;
        }
        await sqlClient.unsafe(`update media_migrations set rewritten = true where from_url = $1`, [d.from_url] as any);
        switched++;
      }
    }

    return summary({ foundInDatabaseNow: found.size, columnsWithMedia: hot.map((c) => `${c.table_name}.${c.column_name}`), copiedThisRun: copied, switchedThisRun: switched, rowsChanged });
  } catch (e: any) {
    console.error('[migrate-media]', e);
    return NextResponse.json({ error: String(e?.message || e) }, { status: 500 });
  }
}
