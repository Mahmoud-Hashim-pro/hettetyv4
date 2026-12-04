/**
 * HETTETY v4 — Native Neon Object Storage Client (S3-Compatible)
 *
 * Uses @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner with `forcePathStyle: true`
 * matching Neon Console -> Storage -> s3-client.ts configuration (default bucket: "assets").
 *
 * Environment variables (from Neon Console -> Connect -> Storage -> .env):
 *   AWS_ENDPOINT_URL_S3      (or NEON_STORAGE_ENDPOINT)
 *   AWS_ACCESS_KEY_ID
 *   AWS_SECRET_ACCESS_KEY
 *   AWS_REGION               (e.g. "eu-central-1" or "auto")
 *   NEON_STORAGE_BUCKET      (defaults to "assets")
 */

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const DEFAULT_NEON_STORAGE_BUCKET = 'assets';
const MAX_VIDEO_UPLOAD_BYTES = 80 * 1024 * 1024;
const MAX_DOCUMENT_UPLOAD_BYTES = 15 * 1024 * 1024;

export const ALLOWED_UPLOAD_MIMES = new Set([
  // High-resolution property photography & panoramas
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/gif',
  // Video walkthroughs
  'video/mp4',
  'video/quicktime',
  'video/webm',
  // 3D Gaussian Splatting & calibrated meshes
  'application/octet-stream',
  'model/gltf-binary',
  'model/gltf+json',
  // Legal deeds, brochures & floor plans
  'application/pdf',
]);

let cachedS3Client: S3Client | null = null;
let cachedClientSignature = '';

function cleanEnvValue(raw: string | undefined): string {
  let val = String(raw || '').trim();
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

export function getNeonStorageBucket(): string {
  return (
    cleanEnvValue(process.env.NEON_STORAGE_BUCKET) ||
    cleanEnvValue(process.env.S3_BUCKET_NAME) ||
    cleanEnvValue(process.env.AWS_S3_BUCKET) ||
    DEFAULT_NEON_STORAGE_BUCKET
  );
}

export function getNeonStorageEndpoint(): string | undefined {
  const ep =
    cleanEnvValue(process.env.AWS_ENDPOINT_URL_S3) ||
    cleanEnvValue(process.env.AWS_ENDPOINT_URL) ||
    cleanEnvValue(process.env.NEON_STORAGE_ENDPOINT) ||
    cleanEnvValue(process.env.S3_ENDPOINT) ||
    '';
  return ep || undefined;
}

export function isNeonStorageConfigured(): boolean {
  const hasCreds = Boolean(
    cleanEnvValue(process.env.AWS_ACCESS_KEY_ID) &&
      cleanEnvValue(process.env.AWS_SECRET_ACCESS_KEY)
  );
  const hasEndpoint = Boolean(getNeonStorageEndpoint());
  return hasCreds && (hasEndpoint || Boolean(cleanEnvValue(process.env.AWS_REGION)));
}

function getNeonS3Client(): S3Client {
  const endpoint = getNeonStorageEndpoint();
  const region =
    cleanEnvValue(process.env.AWS_REGION) ||
    cleanEnvValue(process.env.NEON_STORAGE_REGION) ||
    'eu-central-1';
  const accessKeyId = cleanEnvValue(process.env.AWS_ACCESS_KEY_ID);
  const secretAccessKey = cleanEnvValue(process.env.AWS_SECRET_ACCESS_KEY);
  const sig = `${endpoint || ''}|${region}|${accessKeyId}`;
  if (cachedS3Client && cachedClientSignature === sig) return cachedS3Client;

  cachedClientSignature = sig;
  cachedS3Client = new S3Client({
    forcePathStyle: true,
    region,
    ...(endpoint ? { endpoint } : {}),
    ...(accessKeyId && secretAccessKey
      ? {
          credentials: {
            accessKeyId,
            secretAccessKey,
          },
        }
      : {}),
  });
  return cachedS3Client;
}

/** Prevents path traversal, leading slashes, and control characters in object keys. */
export function sanitizeStorageKey(rawKey: string): string {
  const cleaned = String(rawKey || '')
    .replace(/\\/g, '/')
    .replace(/\.\./g, '')
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9/_\-.]/g, '_');

  if (!cleaned || cleaned.length > 512) {
    throw new Error('INVALID_STORAGE_KEY: Key must be a non-empty safe path under 512 chars.');
  }
  return cleaned;
}

export async function createPresignedUploadUrl(
  rawKey: string,
  contentType: string,
  expiresInSeconds = 900
): Promise<{ uploadUrl: string; key: string; bucket: string; expiresIn: number }> {
  const key = sanitizeStorageKey(rawKey);
  const bucket = getNeonStorageBucket();
  const s3 = getNeonS3Client();

  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    ContentType: contentType || 'application/octet-stream',
  });

  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: expiresInSeconds });
  return { uploadUrl, key, bucket, expiresIn: expiresInSeconds };
}

export async function createPresignedDownloadUrl(
  rawKey: string,
  expiresInSeconds = 3600
): Promise<{ url: string; key: string; bucket: string; expiresIn: number }> {
  const key = sanitizeStorageKey(rawKey);
  const bucket = getNeonStorageBucket();
  const s3 = getNeonS3Client();

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
  });

  const url = await getSignedUrl(s3, command, { expiresIn: expiresInSeconds });
  return { url, key, bucket, expiresIn: expiresInSeconds };
}

export async function uploadBufferToNeonStorage(
  rawKey: string,
  body: Buffer | Uint8Array,
  contentType: string
): Promise<{ key: string; bucket: string; url: string; sizeBytes: number }> {
  const key = sanitizeStorageKey(rawKey);
  const bucket = getNeonStorageBucket();
  const s3 = getNeonS3Client();

  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType || 'application/octet-stream',
    })
  );

  const { url } = await createPresignedDownloadUrl(key, 3600 * 24 * 7);
  return { key, bucket, url, sizeBytes: body.byteLength };
}

export async function deleteFromNeonStorage(rawKey: string): Promise<{ deleted: boolean; key: string }> {
  const key = sanitizeStorageKey(rawKey);
  const bucket = getNeonStorageBucket();
  const s3 = getNeonS3Client();

  await s3.send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: key,
    })
  );

  return { deleted: true, key };
}

interface NeonStorageHealth {
  configured: boolean;
  healthy: boolean;
  bucket: string;
  provider: 'neon_storage';
  endpointConfigured: boolean;
  latencyMs?: number;
  error?: string;
}

export async function probeNeonStorageHealth(): Promise<NeonStorageHealth> {
  const bucket = getNeonStorageBucket();
  const configured = isNeonStorageConfigured();
  const endpointConfigured = Boolean(getNeonStorageEndpoint());

  if (!configured) {
    return {
      configured: false,
      healthy: false,
      bucket,
      provider: 'neon_storage',
      endpointConfigured,
    };
  }

  const start = Date.now();
  try {
    const s3 = getNeonS3Client();
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    return {
      configured: true,
      healthy: true,
      bucket,
      provider: 'neon_storage',
      endpointConfigured,
      latencyMs: Date.now() - start,
    };
  } catch (err: any) {
    return {
      configured: true,
      healthy: false,
      bucket,
      provider: 'neon_storage',
      endpointConfigured,
      latencyMs: Date.now() - start,
      error: err?.message || 'Bucket check failed',
    };
  }
}

/** Extracts a sanitized Neon storage key from `/api/storage?action=file&path=...` or configured S3 URL. */
export function extractStoragePathFromUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/api/storage')) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      const p = parsed.searchParams.get('path');
      if (p) return sanitizeStorageKey(p);
    } catch {
      return null;
    }
  }
  const ep = getNeonStorageEndpoint();
  if (ep && trimmed.startsWith('https://')) {
    try {
      const epUrl = new URL(ep);
      const parsed = new URL(trimmed);
      const bucket = getNeonStorageBucket();
      if (parsed.hostname === epUrl.hostname && parsed.pathname.startsWith(`/${bucket}/`)) {
        const rawKey = decodeURIComponent(parsed.pathname.slice(bucket.length + 2));
        return sanitizeStorageKey(rawKey);
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Collects all storage keys referenced inside a property record. */
export function collectPropertyStorageKeys(prop: Record<string, any> | null | undefined): string[] {
  if (!prop || typeof prop !== 'object') return [];
  const candidates: unknown[] = [
    prop.imageUrl,
    prop.videoUrl,
    prop.masterPlanUrl,
    ...(Array.isArray(prop.images) ? prop.images : []),
    ...(Array.isArray(prop.panoramas) ? prop.panoramas : []),
    ...(Array.isArray(prop.floorPlanUrls) ? prop.floorPlanUrls : []),
    ...(Array.isArray(prop.legalDocs) ? prop.legalDocs : []),
    prop.threeDTour?.assetUrl,
    prop.threeDTour?.representation?.gaussianSplat?.url,
    prop.threeDTour?.representation?.mesh?.url,
  ];
  const keys = new Set<string>();
  for (const cand of candidates) {
    const k = extractStoragePathFromUrl(cand);
    if (k) keys.add(k);
  }
  return Array.from(keys);
}

/** Best-effort deletion of one or more Neon S3 storage keys without blocking DB cleanup. */
export async function deleteStorageKeysBestEffort(keys: Iterable<string>): Promise<void> {
  if (!isNeonStorageConfigured()) return;
  const unique = Array.from(new Set(Array.from(keys).filter(Boolean)));
  if (unique.length === 0) return;
  await Promise.allSettled(
    unique.map(async (key) => {
      try {
        await deleteFromNeonStorage(key);
      } catch (err: any) {
        console.warn(`[NeonStorage] Failed to delete object "${key}":`, err?.message || err);
      }
    })
  );
}

/** Reads an object directly from Neon S3 storage using a Fetch-compatible response adapter. */
export async function getNeonObjectForFetch(rawKey: string): Promise<{
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  arrayBuffer: () => Promise<ArrayBuffer>;
}> {
  const key = sanitizeStorageKey(rawKey);
  const bucket = getNeonStorageBucket();
  const s3 = getNeonS3Client();
  const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const bytes = out.Body ? await out.Body.transformToByteArray() : new Uint8Array(0);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const len = String(out.ContentLength ?? copy.byteLength);
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-length' ? len : null),
    },
    arrayBuffer: async () => copy.buffer,
  };
}
