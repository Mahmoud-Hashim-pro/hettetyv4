/**
 * Turns { fileUrl } parts into { inlineData } by fetching them server-side.
 *
 * Strictly pinned to:
 *   1. Official Firebase Storage download URLs for the configured project bucket.
 *   2. Neon-staged `/api/storage?action=file&path=...` paths (read directly from S3).
 *   3. Configured Neon Object Storage S3 endpoint/bucket URLs.
 * Arbitrary external hosts, metadata IPs, redirects, and cross-user private assets
 * are strictly refused to prevent SSRF and IDOR.
 */
import { ensureNeonSchema, getNeonSql, isNeonConfigured } from './neon.js';
import {
  getNeonObjectForFetch,
  getNeonStorageBucket,
  getNeonStorageEndpoint,
  isNeonStorageConfigured,
  sanitizeStorageKey,
} from './storage.js';
import { Message, Part, ProviderError } from './types.js';

const STORAGE_HOST = 'firebasestorage.googleapis.com';
/** Storage rules cap a PDF at 15MB; refuse anything larger before buffering it. */
const MAX_FETCH_BYTES = 16 * 1024 * 1024;
/** Bound aggregate payload size across all attachments in a single request (25MB). */
const MAX_AGGREGATE_FETCH_BYTES = 25 * 1024 * 1024;
/** Maximum number of file attachments allowed per AI request. */
const MAX_FILE_ATTACHMENTS = 5;

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
]);

function getAllowedAppOrigins(): Set<string> {
  const hosts = new Set<string>(['hettety.vercel.app', 'localhost', '127.0.0.1']);
  for (const raw of [process.env.APP_URL, process.env.VERCEL_URL]) {
    if (!raw) continue;
    try {
      const candidate = raw.trim().startsWith('http') ? raw.trim() : `https://${raw.trim()}`;
      hosts.add(new URL(candidate).hostname.toLowerCase());
    } catch {
      // Ignore invalid env URL
    }
  }
  return hosts;
}

async function isPropertyOwnerInNeon(propertyId: string, callerUid?: string): Promise<boolean> {
  if (!callerUid || !isNeonConfigured()) return false;
  try {
    await ensureNeonSchema();
    const sql = getNeonSql();
    const rows = (await sql`
      SELECT author_uid FROM properties WHERE id = ${propertyId} LIMIT 1
    `) as Record<string, any>[];
    return Boolean(rows[0]?.author_uid && rows[0].author_uid === callerUid);
  } catch {
    return false;
  }
}

async function assertObjectNamespaceAndOwnership(
  storageObjectPath: string,
  callerUid: string | undefined,
  isAdmin: boolean | undefined,
  allowUploadsNamespace: boolean
): Promise<void> {
  const normalized = storageObjectPath.replace(/^\/+/, '');
  if (normalized.includes('..') || normalized.includes('\\')) {
    throw new ProviderError('Path traversal detected in fileUrl: ".." and "\\" are not permitted', 400, false);
  }

  const allowedNs = allowUploadsNamespace
    ? /^(properties|user_documents|uploads)\//
    : /^(properties|user_documents)\//;
  if (!allowedNs.test(normalized)) {
    throw new ProviderError(
      'Invalid storage object namespace: only properties and user_documents are permitted',
      400,
      false
    );
  }

  if (isAdmin) return;

  // 1. Private user documents: user_documents/{userId}/...
  const userDocMatch = normalized.match(/^user_documents\/([^/]+)\//);
  if (userDocMatch) {
    if (!callerUid || userDocMatch[1] !== callerUid) {
      throw new ProviderError("Unauthorized: You cannot attach another user's private documents", 403, false);
    }
    return;
  }

  // 2. Private user uploads: uploads/{userId}/...
  const uploadsMatch = normalized.match(/^uploads\/([^/]+)\//);
  if (uploadsMatch) {
    if (!callerUid || uploadsMatch[1] !== callerUid) {
      throw new ProviderError("Unauthorized: You cannot attach another user's private uploads", 403, false);
    }
    return;
  }

  // 3. Private 3D raw captures: properties/{propertyOrOwner}/3d/raw/...
  const raw3dMatch = normalized.match(/^properties\/([^/]+)\/3d\/raw\//);
  if (raw3dMatch) {
    const scopeId = raw3dMatch[1];
    if (!callerUid || (scopeId !== callerUid && !(await isPropertyOwnerInNeon(scopeId, callerUid)))) {
      throw new ProviderError('Unauthorized: You cannot attach private raw 3D capture assets', 403, false);
    }
    return;
  }

  // 4. Confidential property namespaces: properties/{ownerOrProp}/(legal|private|confidential|contracts|deeds)/...
  const confidentialDocMatch = normalized.match(
    /^properties\/([^/]+)\/(legal|private|confidential|contracts|deeds)\//
  );
  if (confidentialDocMatch) {
    const scopeId = confidentialDocMatch[1];
    if (!callerUid || (scopeId !== callerUid && !(await isPropertyOwnerInNeon(scopeId, callerUid)))) {
      if (confidentialDocMatch[2] === 'legal') {
        throw new ProviderError("Unauthorized: You cannot attach another user's legal documents", 403, false);
      }
      throw new ProviderError(
        `Unauthorized: You cannot attach confidential property documents (${confidentialDocMatch[2]})`,
        403,
        false
      );
    }
    return;
  }

  // 5. Staged AI brochures: properties/{ownerUid}/ai-...
  const stagedAiMatch = normalized.match(/^properties\/([^/]+)\/ai-[^/]+$/);
  if (stagedAiMatch) {
    const scopeId = stagedAiMatch[1];
    if (!callerUid || (scopeId !== callerUid && !(await isPropertyOwnerInNeon(scopeId, callerUid)))) {
      throw new ProviderError("Unauthorized: You cannot attach another user's staged AI files", 403, false);
    }
  }
}

type FetchTarget =
  | { kind: 'http'; url: URL }
  | { kind: 'neon_s3_direct'; key: string };

async function resolveFetchTarget(
  raw: string,
  callerUid?: string,
  isAdmin?: boolean
): Promise<FetchTarget> {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ProviderError('`fileUrl.url` is not a valid URL', 400);
  }
  const trimmed = raw.trim();

  // 1. Relative Neon Storage proxy URL (`/api/storage?action=file&path=...`)
  if (trimmed.startsWith('/api/storage')) {
    let relUrl: URL;
    try {
      relUrl = new URL(trimmed, 'https://hettety.vercel.app');
    } catch {
      throw new ProviderError('`fileUrl.url` is not a valid URL', 400);
    }
    if (relUrl.pathname !== '/api/storage' || relUrl.searchParams.get('action') !== 'file') {
      throw new ProviderError('Invalid /api/storage file URL', 400);
    }
    const rawPath = relUrl.searchParams.get('path') || '';
    if (!rawPath || rawPath.includes('..') || rawPath.includes('\\')) {
      throw new ProviderError('Path traversal detected in fileUrl: ".." and "\\" are not permitted', 400, false);
    }
    const key = sanitizeStorageKey(rawPath);
    await assertObjectNamespaceAndOwnership(key, callerUid, isAdmin, true);
    return { kind: 'neon_s3_direct', key };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ProviderError('`fileUrl.url` is not a valid URL', 400);
  }

  const hostLower = url.hostname.toLowerCase();
  const allowedAppHosts = getAllowedAppOrigins();

  // 2. Absolute app-origin `/api/storage?action=file&path=...`
  if (
    url.pathname === '/api/storage' &&
    url.searchParams.get('action') === 'file' &&
    allowedAppHosts.has(hostLower)
  ) {
    const isLocal = hostLower === 'localhost' || hostLower === '127.0.0.1';
    if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
      throw new ProviderError('`fileUrl.url` must be https', 400);
    }
    const rawPath = url.searchParams.get('path') || '';
    if (!rawPath || rawPath.includes('..') || rawPath.includes('\\')) {
      throw new ProviderError('Path traversal detected in fileUrl: ".." and "\\" are not permitted', 400, false);
    }
    const key = sanitizeStorageKey(rawPath);
    await assertObjectNamespaceAndOwnership(key, callerUid, isAdmin, true);
    return { kind: 'neon_s3_direct', key };
  }

  if (url.protocol !== 'https:') {
    throw new ProviderError('`fileUrl.url` must be https', 400);
  }

  // 3. Configured Neon Object Storage S3 endpoint URL
  const s3Endpoint = getNeonStorageEndpoint();
  if (isNeonStorageConfigured() && s3Endpoint) {
    try {
      const s3Host = new URL(s3Endpoint).hostname.toLowerCase();
      const bucket = getNeonStorageBucket();
      if (hostLower === s3Host && url.pathname.startsWith(`/${bucket}/`)) {
        const decodedPath = decodeURIComponent(url.pathname);
        if (decodedPath.includes('..') || url.pathname.includes('..') || decodedPath.includes('\\')) {
          throw new ProviderError('Path traversal detected in fileUrl: ".." and "\\" are not permitted', 400, false);
        }
        const key = sanitizeStorageKey(decodedPath.slice(bucket.length + 2));
        await assertObjectNamespaceAndOwnership(key, callerUid, isAdmin, true);
        return { kind: 'http', url };
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
    }
  }

  // 4. Official Firebase Storage URL
  if (hostLower !== STORAGE_HOST) {
    throw new ProviderError(`Only ${STORAGE_HOST} files can be fetched`, 400);
  }

  // Pin to configured Firebase Storage bucket when set (or production official bucket)
  const bucket =
    process.env.STORAGE_BUCKET ||
    (process.env.NODE_ENV === 'production' ? 'gen-lang-client-0748002195.firebasestorage.app' : undefined);
  if (bucket && !url.pathname.startsWith(`/v0/b/${bucket}/`)) {
    throw new ProviderError("That file is not in this project's storage bucket", 400);
  }

  const decodedPath = decodeURIComponent(url.pathname);
  if (decodedPath.includes('..') || url.pathname.includes('..') || decodedPath.includes('\\')) {
    throw new ProviderError('Path traversal detected in fileUrl: ".." and "\\" are not permitted', 400, false);
  }

  const objMarkerIdx = decodedPath.indexOf('/o/');
  if (objMarkerIdx === -1) {
    throw new ProviderError(
      'Invalid storage object namespace: only properties and user_documents are permitted',
      400,
      false
    );
  }
  const objectPath = decodedPath.slice(objMarkerIdx + 3);
  await assertObjectNamespaceAndOwnership(objectPath, callerUid, isAdmin, false);

  return { kind: 'http', url };
}

function verifyFileSignature(buf: Buffer, mimeType: string) {
  if (buf.length < 4) {
    throw new ProviderError('File is too small or truncated', 400, false);
  }
  if (mimeType === 'application/pdf') {
    if (buf[0] !== 0x25 || buf[1] !== 0x50 || buf[2] !== 0x44 || buf[3] !== 0x46) {
      throw new ProviderError('File content does not match PDF signature (%PDF-)', 400, false);
    }
  } else if (mimeType === 'image/jpeg') {
    if (buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF) {
      throw new ProviderError('File content does not match JPEG signature', 400, false);
    }
  } else if (mimeType === 'image/png') {
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47) {
      throw new ProviderError('File content does not match PNG signature', 400, false);
    }
  } else if (mimeType === 'image/webp') {
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
      throw new ProviderError('File content does not match WebP signature', 400, false);
    }
  } else if (mimeType === 'video/mp4') {
    if (buf.length < 8 || buf.toString('ascii', 4, 8) !== 'ftyp') {
      throw new ProviderError('File content does not match MP4 signature (ftyp)', 400, false);
    }
  } else if (mimeType === 'image/gif') {
    if (buf.length < 6 || !buf.toString('ascii', 0, 6).startsWith('GIF8')) {
      throw new ProviderError('File content does not match GIF signature', 400, false);
    }
  }
}

class AggregateByteTracker {
  private totalBytes = 0;
  constructor(private readonly maxBytes: number = MAX_AGGREGATE_FETCH_BYTES) {}

  addAndCheck(chunkBytes: number, reader?: { cancel: () => Promise<any> | any }): void {
    this.totalBytes += chunkBytes;
    if (this.totalBytes > this.maxBytes) {
      if (reader && typeof reader.cancel === 'function') {
        try {
          reader.cancel();
        } catch {
          // ignore error on reader cancel
        }
      }
      throw new ProviderError(
        `Aggregate attachment size exceeds maximum allowed ${Math.round(this.maxBytes / (1024 * 1024))}MB limit`,
        413,
        false
      );
    }
  }

  getTotal(): number {
    return this.totalBytes;
  }
}

async function readStreamWithLimit(
  res: any,
  maxBytes: number,
  tracker?: AggregateByteTracker
): Promise<Buffer> {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let fileBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          fileBytes += value.byteLength;
          if (fileBytes > maxBytes) {
            await reader.cancel();
            throw new ProviderError('That file is too large to read', 413, false);
          }
          if (tracker) {
            tracker.addAndCheck(value.byteLength, reader);
          }
          chunks.push(value);
        }
      }
    } catch (err: any) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(`Error streaming file: ${err?.message || err}`, 400, false);
    }
    return Buffer.concat(chunks);
  }

  // Fallback for mock environments / non-streaming response objects
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new ProviderError('That file is too large to read', 413, false);
  }
  if (tracker) {
    tracker.addAndCheck(buf.byteLength);
  }
  return buf;
}

async function fetchAsInline(target: FetchTarget, mimeType: string, tracker?: AggregateByteTracker) {
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new ProviderError(`Unsupported file mimeType "${mimeType}"`, 400, false);
  }

  let res: any;
  if (target.kind === 'neon_s3_direct') {
    if (!isNeonStorageConfigured()) {
      throw new ProviderError('Neon Object Storage is not configured to read staged file', 503, false);
    }
    try {
      res = await getNeonObjectForFetch(target.key);
    } catch (s3Err: any) {
      throw new ProviderError(`Could not read the uploaded file (${s3Err?.message || 'storage error'})`, 400, false);
    }
  } else {
    try {
      res = await fetch(target.url.toString(), {
        redirect: 'error',
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15000) : undefined,
      });
    } catch (fetchErr: any) {
      if (fetchErr?.name === 'TimeoutError') {
        throw new ProviderError('File download timed out after 15 seconds', 504, true);
      }
      if (fetchErr?.message?.includes('redirect') || fetchErr?.name === 'TypeError') {
        throw new ProviderError('Refusing unexpected redirect on storage download URL', 400, false);
      }
      throw new ProviderError(`Could not fetch file: ${fetchErr?.message || fetchErr}`, 400, false);
    }
  }

  if (!res.ok) {
    throw new ProviderError(`Could not read the uploaded file (${res.status})`, 400, false);
  }
  const declared = Number(res.headers?.get ? res.headers.get('content-length') : 0);
  if (declared > MAX_FETCH_BYTES) {
    throw new ProviderError('That file is too large to read', 413, false);
  }
  if (tracker && declared > 0 && tracker.getTotal() + declared > MAX_AGGREGATE_FETCH_BYTES) {
    throw new ProviderError(
      `Aggregate attachment size exceeds maximum allowed ${Math.round(MAX_AGGREGATE_FETCH_BYTES / (1024 * 1024))}MB limit`,
      413,
      false
    );
  }

  const buf = await readStreamWithLimit(res, MAX_FETCH_BYTES, tracker);
  verifyFileSignature(buf, mimeType);

  return { inlineData: { mimeType, data: buf.toString('base64') } } as Part;
}

/** Resolves every fileUrl part in the conversation, leaving other parts untouched. */
export async function resolveFileUrls(
  contents: Message[],
  callerUid?: string,
  isAdmin?: boolean
): Promise<Message[]> {
  const fileParts: { url: string; mimeType: string }[] = [];
  for (const m of contents) {
    for (const p of m.parts) {
      if ('fileUrl' in p && p.fileUrl) {
        fileParts.push(p.fileUrl);
      }
    }
  }

  if (fileParts.length === 0) return contents;

  if (fileParts.length > MAX_FILE_ATTACHMENTS) {
    throw new ProviderError(
      `Too many file attachments (maximum ${MAX_FILE_ATTACHMENTS} permitted per AI request)`,
      400,
      false
    );
  }

  const tracker = new AggregateByteTracker(MAX_AGGREGATE_FETCH_BYTES);

  return Promise.all(
    contents.map(async (m) => ({
      ...m,
      parts: await Promise.all(
        m.parts.map(async (part) => {
          if (!('fileUrl' in part)) return part;
          const { url, mimeType } = part.fileUrl;
          if (typeof mimeType !== 'string' || !mimeType) {
            throw new ProviderError('`fileUrl.mimeType` is required', 400);
          }
          const target = await resolveFetchTarget(url, callerUid, isAdmin);
          return fetchAsInline(target, mimeType, tracker);
        })
      ),
    }))
  );
}
