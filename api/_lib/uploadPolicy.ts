/**
 * HETTETY v4 — Shared Upload Validation Policy & GCS V4 Signed URL Signer
 * Shared between /api/upload and /api/reconstruction.
 */

import crypto from 'crypto';
import path from 'path';

export const ALLOWED_PHOTO_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
]);

export const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
]);

export const ALLOWED_PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic']);
export const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm']);

export const MAX_PHOTO_BYTES = 50 * 1024 * 1024; // 50MB
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024; // 500MB
export const MAX_TOTAL_SESSION_BYTES = 2 * 1024 * 1024 * 1024; // 2GB
export const MAX_UPLOAD_FILES_PER_SESSION = 500;

export interface ValidatedUploadFile {
  index: number;
  safeName: string;
  ext: string;
  contentType: string;
  sizeBytes: number;
  checksum?: string;
  isVideo: boolean;
}

export interface ValidateUploadManifestOptions {
  type?: unknown;
  /** When true (e.g. /api/upload), reject filenames containing traversal sequences outright. */
  rejectTraversalInFilename?: boolean;
  /** When true (e.g. /api/reconstruction), enforce duplicate checksum checks if checksums supplied. */
  checkDuplicateChecksums?: boolean;
}

export type ValidateUploadManifestResult =
  | { ok: true; files: ValidatedUploadFile[]; totalBytes: number; status?: number; error?: string }
  | { ok: false; status: number; error: string; files?: ValidatedUploadFile[]; totalBytes?: number };

export function validateUploadManifestFiles(
  files: any[],
  options: ValidateUploadManifestOptions = {}
): ValidateUploadManifestResult {
  const isVideoSession = options.type === 'video';
  let totalBytes = 0;
  const seenNames = new Set<string>();
  const seenChecksums = new Set<string>();
  const validated: ValidatedUploadFile[] = [];

  for (let idx = 0; idx < files.length; idx++) {
    const f = files[idx];
    if (!f || typeof f !== 'object') {
      return {
        ok: false,
        status: 400,
        error: `INVALID_FILE: Item at index ${idx} is not a valid file object.`,
      };
    }

    const rawName = f.name !== undefined && f.name !== null ? String(f.name) : '';
    if (options.rejectTraversalInFilename && (!rawName || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\'))) {
      return {
        ok: false,
        status: 400,
        error: rawName
          ? `PATH_TRAVERSAL_DETECTED: Filename '${rawName}' contains directory traversal sequences.`
          : `INVALID_FILENAME: File at index ${idx} is missing a filename.`,
      };
    }

    const fallbackName = isVideoSession ? `frame_${idx}.mp4` : `frame_${idx}.jpg`;
    const effectiveRaw = f.name !== undefined && f.name !== null ? rawName : fallbackName;
    const baseName = path.basename(effectiveRaw.replace(/\\/g, '/'));
    const ext = path.extname(baseName).toLowerCase();
    const safeName = baseName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_');

    const mime = f.mimeType ? String(f.mimeType).toLowerCase().trim() : '';
    const isFileVideo = options.rejectTraversalInFilename
      ? isVideoSession || mime.startsWith('video/') || ALLOWED_VIDEO_EXTS.has(ext)
      : isVideoSession;

    if (isFileVideo) {
      if (mime && !ALLOWED_VIDEO_MIMES.has(mime)) {
        return {
          ok: false,
          status: 400,
          error: `INVALID_FILE_TYPE: Unsupported video MIME type '${f.mimeType}'. Allowed: ${Array.from(ALLOWED_VIDEO_MIMES).join(', ')}.`,
        };
      }
      if (!ext || !ALLOWED_VIDEO_EXTS.has(ext)) {
        return {
          ok: false,
          status: 400,
          error: `INVALID_FILENAME: Unsupported video extension '${ext || '(none)'}'. Allowed: ${Array.from(ALLOWED_VIDEO_EXTS).join(', ')}.`,
        };
      }
    } else {
      if (mime && !ALLOWED_PHOTO_MIMES.has(mime)) {
        return {
          ok: false,
          status: 400,
          error: `INVALID_FILE_TYPE: Unsupported photo MIME type '${f.mimeType}'. Allowed: ${Array.from(ALLOWED_PHOTO_MIMES).join(', ')}.`,
        };
      }
      if (!ext || !ALLOWED_PHOTO_EXTS.has(ext)) {
        return {
          ok: false,
          status: 400,
          error: `INVALID_FILENAME: Unsupported photo extension '${ext || '(none)'}'. Allowed: ${Array.from(ALLOWED_PHOTO_EXTS).join(', ')}.`,
        };
      }
    }

    const size = Number(f.sizeBytes || 0);
    if (f.sizeBytes !== undefined && (size < 0 || !Number.isFinite(size))) {
      return {
        ok: false,
        status: 400,
        error: `INVALID_FILE_SIZE: File '${rawName || 'unnamed'}' must have a valid size in bytes.`,
      };
    }

    const maxSingle = isFileVideo ? MAX_VIDEO_BYTES : MAX_PHOTO_BYTES;
    if (size > maxSingle) {
      return {
        ok: false,
        status: 400,
        error: `FILE_TOO_LARGE: File '${rawName || 'unnamed'}' (${Math.round(size / (1024 * 1024))}MB) exceeds maximum limit of ${Math.round(maxSingle / (1024 * 1024))}MB.`,
      };
    }
    totalBytes += size;

    const normName = (options.rejectTraversalInFilename ? safeName : rawName || safeName).toLowerCase().trim();
    if (seenNames.has(normName)) {
      return {
        ok: false,
        status: 400,
        error: `DUPLICATE_FILE_DETECTED: Duplicate file name '${options.rejectTraversalInFilename ? safeName : f.name}' in upload request.`,
      };
    }
    seenNames.add(normName);

    if (options.checkDuplicateChecksums && f.checksum) {
      const normSum = String(f.checksum).toLowerCase().trim();
      if (seenChecksums.has(normSum)) {
        return {
          ok: false,
          status: 400,
          error: `DUPLICATE_FILE_DETECTED: Duplicate file checksum '${f.checksum}' in capture manifest.`,
        };
      }
      seenChecksums.add(normSum);
    }

    const contentType = mime || (isFileVideo ? 'video/mp4' : 'image/jpeg');
    validated.push({
      index: idx,
      safeName,
      ext,
      contentType,
      sizeBytes: size,
      checksum: f.checksum,
      isVideo: isFileVideo,
    });
  }

  if (totalBytes > MAX_TOTAL_SESSION_BYTES) {
    return {
      ok: false,
      status: 400,
      error: `CAPTURE_PAYLOAD_EXCEEDED: Total upload session size (${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)}GB) exceeds 2GB maximum limit.`,
    };
  }

  return { ok: true, files: validated, totalBytes };
}

function getGcsPrivateKey(): string {
  const key = process.env.GCS_PRIVATE_KEY;
  if (!key || !key.includes('BEGIN PRIVATE KEY')) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CONFIGURATION_ERROR: GCS_PRIVATE_KEY containing RSA PEM private key is mandatory in production.');
    }
  }
  return key || '';
}

/**
 * Generates an authentic Google Cloud Storage V4 Signed PUT URL
 * Strictly uses RSA-SHA256 signing with Google Service Account private key in production.
 */
export function generateV4SignedUploadUrl(
  bucket: string,
  storagePath: string,
  contentType: string,
  expiresSeconds = 900
): { uploadUrl: string; expiresAt: string; storagePath: string } {
  const privateKeyPem = getGcsPrivateKey();
  const clientEmail =
    process.env.GCS_CLIENT_EMAIL ||
    (process.env.NODE_ENV === 'production' ? '' : 'hettety-storage-signer@hettety-prod.iam.gserviceaccount.com');

  if (process.env.NODE_ENV === 'production' && !clientEmail) {
    throw new Error('CONFIGURATION_ERROR: GCS_CLIENT_EMAIL is mandatory in production.');
  }

  const now = new Date();
  const dateStr = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateOnly = dateStr.slice(0, 8);

  const credential = `${clientEmail}/${dateOnly}/auto/storage/goog4_request`;
  const signedHeaders = 'content-type;host';
  const host = `${bucket}.storage.googleapis.com`;

  const queryParams = new URLSearchParams({
    'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
    'X-Goog-Credential': credential,
    'X-Goog-Date': dateStr,
    'X-Goog-Expires': String(expiresSeconds),
    'X-Goog-SignedHeaders': signedHeaders,
  });

  const canonicalRequest = [
    'PUT',
    `/${encodeURI(storagePath)}`,
    queryParams.toString(),
    `content-type:${contentType}`,
    `host:${host}`,
    '',
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'GOOG4-RSA-SHA256',
    dateStr,
    `${dateOnly}/auto/storage/goog4_request`,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  let signature: string;
  if (privateKeyPem && privateKeyPem.includes('BEGIN PRIVATE KEY')) {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(stringToSign);
    signature = signer.sign(privateKeyPem, 'hex');
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CONFIGURATION_ERROR: Cannot sign GCS V4 URLs in production without GCS_PRIVATE_KEY.');
    }
    signature = crypto.createHash('sha256').update(`test-sig:${stringToSign}`).digest('hex');
  }

  queryParams.set('X-Goog-Signature', signature);

  const uploadUrl = `https://${host}/${encodeURI(storagePath)}?${queryParams.toString()}`;
  const expiresAt = new Date(now.getTime() + expiresSeconds * 1000).toISOString();

  return { uploadUrl, expiresAt, storagePath };
}
