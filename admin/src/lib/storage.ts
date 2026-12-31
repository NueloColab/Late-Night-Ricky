import { v2 as cloudinary } from 'cloudinary';
import { writeFile } from 'fs/promises';
import { mkdir } from 'fs/promises';
import path from 'path';

// Cloudinary configuration
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || 'dfllse3az',
  api_key: process.env.CLOUDINARY_API_KEY || '999646942898938',
  api_secret: process.env.CLOUDINARY_API_SECRET || 'ZPTfioQjEGd-KeWpi-6cWZm2XrQ',
  secure: true,
});

const CLOUDINARY_FOLDER = 'nuelo/late-night-ricky/media';

// ---------- Our own storage (Vercel Blob) ----------
// Used whenever BLOB_READ_WRITE_TOKEN is set. Cloudinary is only the fallback.
const BLOB_API = process.env.VERCEL_BLOB_API_URL || 'https://vercel.com/api/blob';
const BLOB_API_VERSION = '11';

export function ownStorageReady(): boolean {
  return !!process.env.BLOB_READ_WRITE_TOKEN;
}

const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', pdf: 'application/pdf',
};

export function mimeFor(name: string, fallback = 'application/octet-stream'): string {
  const ext = (name.split('?')[0].split('.').pop() || '').toLowerCase();
  return MIME[ext] || fallback;
}

// Saves bytes at the given path in our own storage and returns the public address
export async function putOwn(pathname: string, body: Buffer | ArrayBuffer, contentType: string): Promise<string> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) throw new Error('Own storage is not connected');
  const res = await fetch(`${BLOB_API}/?${new URLSearchParams({ pathname })}`, {
    method: 'PUT',
    body: body as any,
    headers: {
      authorization: `Bearer ${token}`,
      'x-api-version': BLOB_API_VERSION,
      'x-content-type': contentType || 'application/octet-stream',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-cache-control-max-age': '31536000',
    },
  });
  if (!res.ok) {
    let msg = `Storage upload failed (${res.status})`;
    try { const j = await res.json(); msg = j?.error?.message || msg; } catch {}
    throw new Error(msg);
  }
  const data = await res.json();
  return data.url as string;
}

export function isBlobConfigured(): boolean {
  return true;
}

export function getBlobStatus(): { configured: boolean; tokenPrefix: string | null; error?: string } {
  return { configured: true, tokenPrefix: ownStorageReady() ? 'own-storage' : 'cloudinary' };
}

export async function storeFile(
  file: File | Buffer,
  filename: string,
): Promise<{ url: string; size: number }> {
  const size = Buffer.isBuffer(file) ? file.length : file.size;

  // Our own storage first. Cloudinary below is only used if it is not connected.
  if (ownStorageReady()) {
    const buffer = Buffer.isBuffer(file) ? file : Buffer.from(await file.arrayBuffer());
    const type = (!Buffer.isBuffer(file) && (file as File).type) || mimeFor(filename);
    const safe = filename.replace(/[^\w.\-]+/g, '_');
    const url = await putOwn(`lnr/uploads/${safe}`, buffer, type);
    return { url, size };
  }

  try {
    const buffer = Buffer.isBuffer(file) ? file : Buffer.from(await file.arrayBuffer());
    const base64Data = `data:application/octet-stream;base64,${buffer.toString('base64')}`;
    
    const result = await cloudinary.uploader.upload(base64Data, {
      public_id: filename.replace(/\.[^.]+$/, ''),
      folder: CLOUDINARY_FOLDER,
      overwrite: true,
      resource_type: 'auto',
    });

    return { url: result.secure_url, size: result.bytes || size };
  } catch (err: any) {
    console.error('[Cloudinary] Upload failed:', err);
    // Fallback to local storage in development
    if (process.env.NODE_ENV === 'development') {
      const uploadsDir = path.join(process.cwd(), '..', 'uploads');
      await mkdir(uploadsDir, { recursive: true });
      const filePath = path.join(uploadsDir, filename);
      const buf = Buffer.isBuffer(file) ? file : Buffer.from(await (file as File).arrayBuffer());
      await writeFile(filePath, buf);
      return { url: `/uploads/${filename}`, size };
    }
    throw new Error(`Cloudinary upload failed: ${err.message || err}`);
  }
}

// Also export cloudinary for direct use if needed
export { cloudinary };