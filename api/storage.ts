/**
 * GET / POST /api/storage — HETTETY v4 Native Neon Object Storage API
 *
 * Manages high-resolution property images, 360° panoramas, floorplans, 3D assets
 * (.spz / .glb), and legal documents via Neon Object Storage (S3-compatible `assets`
 * bucket) while registering indexed metadata inside Neon Postgres `media_assets`.
 */

import crypto from 'crypto';
import {
  ALLOWED_UPLOAD_MIMES,
  createPresignedDownloadUrl,
  createPresignedUploadUrl,
  deleteFromNeonStorage,
  getNeonStorageBucket,
  isNeonStorageConfigured,
  probeNeonStorageHealth,
  sanitizeStorageKey,
  uploadBufferToNeonStorage,
} from './_lib/storage.js';
import { devMemoryStore, ensureNeonSchema, getNeonSql, isNeonConfigured } from './_lib/neon.js';
import { getQueryParams, verifyAuthHeaderAsync, type VerifiedAuthUser } from './_lib/auth.js';
import { parseJsonBodyStrict, SAFE_ID_REGEX } from './_lib/validation.js';
import { mockPropertiesStore } from './_lib/reconstructionAuth.js';

const MAX_INLINE_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB serverless direct proxy cap (use presign-upload for larger 3D/video files)

const PUBLIC_LISTING_MEDIA_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.heic',
  '.avif',
  '.gif',
  '.mp4',
  '.mov',
  '.webm',
  '.spz',
  '.glb',
  '.gltf',
]);

function inferAssetType(mimeType: string, key: string): string {
  const lowerKey = key.toLowerCase();
  if (lowerKey.endsWith('.spz')) return 'spz';
  if (lowerKey.endsWith('.glb') || lowerKey.endsWith('.gltf')) return 'glb';
  if (lowerKey.includes('panorama')) return 'panorama';
  if (lowerKey.includes('floorplan')) return 'floorplan';
  if (mimeType === 'application/pdf' || lowerKey.includes('document')) return 'document';
  if (mimeType.startsWith('video/')) return 'video';
  return 'image';
}

function normalizeAndValidateStorageKey(rawPath: string): string {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('INVALID_REQUEST: Storage path is required.');
  }
  if (rawPath.includes('..') || rawPath.includes('\\')) {
    throw new Error('PATH_TRAVERSAL_DETECTED: Invalid storage path.');
  }
  return sanitizeStorageKey(rawPath);
}

function isPublicListingMediaKey(key: string): boolean {
  const normalized = key.replace(/^\/+/, '').toLowerCase();
  if (!normalized.startsWith('properties/')) return false;
  if (/\/(legal|private|confidential|contracts|deeds|documents|vault|3d\/raw)\//.test(normalized)) {
    return false;
  }
  const fileName = normalized.split('/').pop() || '';
  if (fileName.startsWith('ai-')) return false;
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx === -1) return false;
  const ext = fileName.slice(dotIdx);
  return PUBLIC_LISTING_MEDIA_EXTS.has(ext);
}

async function isPropertyPubliclyVisibleForKey(key: string): Promise<{ visible: boolean; ownerUid?: string }> {
  if (!isNeonConfigured()) {
    const parts = key.split('/').filter(Boolean);
    if (parts[0] === 'properties' && parts[1]) {
      const mockProp = mockPropertiesStore.get(parts[1]) ?? devMemoryStore.properties.get(parts[1]);
      if (
        mockProp &&
        (mockProp.listingState === 'Removed' ||
          mockProp.listingState === 'Draft' ||
          (mockProp as any).verificationStatus === 'Rejected')
      ) {
        return { visible: false, ownerUid: mockProp.authorUid };
      }
    }
    return { visible: true };
  }

  await ensureNeonSchema();
  const sql = getNeonSql();
  const assetRows = (await sql`
    SELECT ma.owner_uid, p.listing_state, p.verification_status, p.author_uid
    FROM media_assets ma
    LEFT JOIN properties p ON p.id = ma.property_id
    WHERE ma.storage_key = ${key}
    LIMIT 1
  `) as Record<string, any>[];

  if (
    assetRows[0]?.listing_state === 'Removed' ||
    assetRows[0]?.listing_state === 'Draft' ||
    assetRows[0]?.verification_status === 'Rejected'
  ) {
    return {
      visible: false,
      ownerUid: assetRows[0].author_uid || assetRows[0].owner_uid,
    };
  }

  const parts = key.split('/').filter(Boolean);
  if (parts[0] === 'properties' && parts[1]) {
    const propRows = (await sql`
      SELECT listing_state, verification_status, author_uid FROM properties WHERE id = ${parts[1]} LIMIT 1
    `) as Record<string, any>[];
    if (
      propRows[0]?.listing_state === 'Removed' ||
      propRows[0]?.listing_state === 'Draft' ||
      propRows[0]?.verification_status === 'Rejected'
    ) {
      return { visible: false, ownerUid: propRows[0].author_uid };
    }
  }

  return { visible: true };
}

async function isPropertyOwnedByActor(
  propertyId: string,
  auth: VerifiedAuthUser
): Promise<{ exists: boolean; owned: boolean }> {
  if (auth.isAdmin) {
    return { exists: true, owned: true };
  }
  const mockProp = mockPropertiesStore.get(propertyId) ?? devMemoryStore.properties.get(propertyId);
  if (mockProp) {
    return { exists: true, owned: mockProp.authorUid === auth.uid };
  }
  if (!isNeonConfigured()) {
    return { exists: false, owned: false };
  }
  await ensureNeonSchema();
  const sql = getNeonSql();
  const rows = (await sql`
    SELECT author_uid, raw_payload FROM properties WHERE id = ${propertyId} LIMIT 1
  `) as Record<string, any>[];
  if (!rows[0]) {
    return { exists: false, owned: false };
  }
  const owner = rows[0].author_uid || rows[0].raw_payload?.authorId;
  return { exists: true, owned: owner === auth.uid };
}

async function isStorageKeyAuthorized(
  key: string,
  auth: VerifiedAuthUser,
  mode: 'read' | 'write' | 'delete'
): Promise<boolean> {
  if (auth.isAdmin) return true;
  const parts = key.split('/').filter(Boolean);
  if (parts.length < 2) return false;

  const [prefix, scopeId] = parts;
  if (prefix === 'user_documents' || prefix === 'uploads') {
    return scopeId === auth.uid;
  }

  if (prefix === 'properties') {
    if (scopeId === auth.uid) {
      return true;
    }
    const ownership = await isPropertyOwnedByActor(scopeId, auth);
    if (ownership.exists) {
      if (ownership.owned) return true;
      if (mode === 'read' && isPublicListingMediaKey(key)) {
        const vis = await isPropertyPubliclyVisibleForKey(key);
        return vis.visible;
      }
      return false;
    }
    // Check if the caller owns the indexed media_assets record (e.g. client-generated draft property folder)
    if (isNeonConfigured()) {
      await ensureNeonSchema();
      const sql = getNeonSql();
      const rows = (await sql`
        SELECT owner_uid, property_id FROM media_assets WHERE storage_key = ${key} LIMIT 1
      `) as Record<string, any>[];
      if (rows[0]) {
        if (rows[0].owner_uid === auth.uid && !rows[0].property_id) {
          return true;
        }
        if (rows[0].property_id) {
          const propOwn = await isPropertyOwnedByActor(String(rows[0].property_id), auth);
          return propOwn.owned;
        }
      }
    }
    if (mode === 'read' && isPublicListingMediaKey(key)) {
      const vis = await isPropertyPubliclyVisibleForKey(key);
      return vis.visible;
    }
    return false;
  }

  return false;
}

function stablePublicAssetUrl(key: string): string {
  return `/api/storage?action=file&path=${encodeURIComponent(key)}`;
}

async function recordMediaAssetMetadata(params: {
  id: string;
  propertyId?: string | null;
  ownerUid: string;
  assetType: string;
  storageKey: string;
  publicUrl: string;
  mimeType: string;
  sizeBytes: number;
  sha256?: string;
}): Promise<void> {
  if (!isNeonConfigured()) return;
  try {
    await ensureNeonSchema();
    const sql = getNeonSql();
    await sql`
      INSERT INTO media_assets (
        id, property_id, owner_uid, asset_type, storage_provider,
        storage_key, public_url, mime_type, size_bytes, sha256, metadata
      ) VALUES (
        ${params.id},
        ${params.propertyId || null},
        ${params.ownerUid},
        ${params.assetType},
        'neon_storage',
        ${params.storageKey},
        ${params.publicUrl},
        ${params.mimeType},
        ${params.sizeBytes},
        ${params.sha256 || null},
        ${JSON.stringify({ bucket: getNeonStorageBucket() })}::jsonb
      )
      ON CONFLICT (storage_key) DO UPDATE SET
        property_id = COALESCE(EXCLUDED.property_id, media_assets.property_id),
        owner_uid = EXCLUDED.owner_uid,
        asset_type = EXCLUDED.asset_type,
        public_url = EXCLUDED.public_url,
        mime_type = EXCLUDED.mime_type,
        size_bytes = CASE
          WHEN EXCLUDED.size_bytes > 0 THEN EXCLUDED.size_bytes
          ELSE media_assets.size_bytes
        END,
        sha256 = COALESCE(EXCLUDED.sha256, media_assets.sha256)
    `;
  } catch (err) {
    // Non-fatal if property_id FK hasn't been committed yet
    console.warn('[api/storage] metadata log warning:', (err as any)?.message || err);
  }
}

export default async function handler(req: any, res: any) {
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader?.('Allow', 'GET, POST, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const query = getQueryParams(req);
  const parsedBody = parseJsonBodyStrict(req);
  if (!parsedBody.ok) {
    return res.status(400).json({ error: parsedBody.error });
  }
  const body = parsedBody.data;
  const action = String(query.action || body.action || 'health').trim();

  // Public health check (safe, no secrets leaked)
  if (req.method === 'GET' && action === 'health') {
    const health = await probeNeonStorageHealth();
    return res.status(200).json({ success: true, ...health });
  }

  // Stable public redirect for non-confidential property listing photos/panoramas/videos
  // (avoids 7-day presigned URL expiration breaking saved property cards)
  if (req.method === 'GET' && action === 'file') {
    if (!isNeonStorageConfigured()) {
      return res.status(503).json({ error: 'NEON_STORAGE_NOT_CONFIGURED' });
    }
    const rawPath = String(query.path || '').trim();
    if (!rawPath) {
      return res.status(400).json({ error: 'INVALID_REQUEST: path is required.' });
    }
    try {
      const key = normalizeAndValidateStorageKey(rawPath);
      let isPublic = isPublicListingMediaKey(key);
      if (isPublic) {
        const vis = await isPropertyPubliclyVisibleForKey(key);
        if (!vis.visible) {
          isPublic = false;
        }
      }
      if (!isPublic) {
        const auth = await verifyAuthHeaderAsync(req);
        if (!auth || !(await isStorageKeyAuthorized(key, auth, 'read'))) {
          return res.status(403).json({ error: 'FORBIDDEN: Private assets require authorized access.' });
        }
      }
      const signed = await createPresignedDownloadUrl(key, 3600);
      res.setHeader?.('Location', signed.url);
      res.setHeader?.('Cache-Control', isPublic ? 'public, max-age=1800' : 'private, no-store');
      return res.status(302).end();
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'Invalid storage path.' });
    }
  }

  if (!isNeonStorageConfigured()) {
    return res.status(503).json({
      error:
        'NEON_STORAGE_NOT_CONFIGURED: Set AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, and AWS_SECRET_ACCESS_KEY from Neon Console -> Storage -> .env.',
      configured: false,
      bucket: getNeonStorageBucket(),
    });
  }

  // All mutating or presigning actions require authenticated Neon user
  const auth = await verifyAuthHeaderAsync(req);
  if (!auth) {
    return res.status(401).json({ error: 'UNAUTHORIZED: Sign in to access Neon Object Storage.' });
  }

  try {
    // 1. PRESIGN DIRECT BROWSER PUT UPLOAD (supports unlimited large images, videos & 3D SPZ/GLB)
    if (action === 'presign-upload') {
      const contentType = String(body.contentType || 'application/octet-stream').trim().toLowerCase();
      if (!ALLOWED_UPLOAD_MIMES.has(contentType)) {
        return res.status(400).json({ error: `UNSUPPORTED_MIME_TYPE: "${contentType}" is not allowed.` });
      }
      const propertyId = typeof body.propertyId === 'string' && body.propertyId.trim() ? body.propertyId.trim() : null;
      if (propertyId) {
        if (!SAFE_ID_REGEX.test(propertyId)) {
          return res.status(400).json({ error: 'INVALID_REQUEST: propertyId contains invalid characters.' });
        }
        const propCheck = await isPropertyOwnedByActor(propertyId, auth);
        if (propCheck.exists && !propCheck.owned) {
          return res.status(403).json({ error: 'FORBIDDEN: You do not own this property.' });
        }
      }

      const rawPath =
        typeof body.path === 'string' && body.path.trim()
          ? body.path.trim()
          : `uploads/${auth.uid}/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${String(body.fileName || 'file.bin')}`;
      let key: string;
      try {
        key = normalizeAndValidateStorageKey(rawPath);
      } catch (err: any) {
        return res.status(400).json({ error: err?.message || 'Invalid storage path.' });
      }

      if (!(await isStorageKeyAuthorized(key, auth, 'write'))) {
        return res.status(403).json({ error: 'FORBIDDEN: Unauthorized storage upload prefix.' });
      }
      const sizeBytes = Number(body.sizeBytes || 0);

      const presigned = await createPresignedUploadUrl(key, contentType, 900);
      const preview = await createPresignedDownloadUrl(key, 3600 * 24 * 7);
      const publicUrl = isPublicListingMediaKey(key) ? stablePublicAssetUrl(key) : preview.url;

      await recordMediaAssetMetadata({
        id: `media_${crypto.randomBytes(8).toString('hex')}`,
        propertyId,
        ownerUid: auth.uid,
        assetType: inferAssetType(contentType, key),
        storageKey: key,
        publicUrl,
        mimeType: contentType,
        sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      });

      return res.status(200).json({
        success: true,
        uploadUrl: presigned.uploadUrl,
        downloadUrl: publicUrl,
        storagePath: presigned.key,
        bucket: presigned.bucket,
        expiresIn: presigned.expiresIn,
      });
    }

    // 2. PRESIGN PRIVATE / ASSET GET DOWNLOAD URL
    if (action === 'presign-download') {
      const rawPath = String(body.path || query.path || '').trim();
      if (!rawPath) {
        return res.status(400).json({ error: 'INVALID_REQUEST: path is required.' });
      }
      let key: string;
      try {
        key = normalizeAndValidateStorageKey(rawPath);
      } catch (err: any) {
        return res.status(400).json({ error: err?.message || 'Invalid storage path.' });
      }
      if (!(await isStorageKeyAuthorized(key, auth, 'read'))) {
        return res.status(403).json({ error: 'FORBIDDEN: You are not authorized to access this file.' });
      }
      const result = await createPresignedDownloadUrl(key, 3600);
      return res.status(200).json({
        success: true,
        url: result.url,
        storagePath: result.key,
        bucket: result.bucket,
        expiresIn: result.expiresIn,
      });
    }

    // 3. DIRECT SERVER-PROXIED UPLOAD (base64 data URI -> Neon Object Storage)
    if (action === 'upload') {
      const rawPath = String(body.path || '').trim();
      const base64Data = String(body.dataBase64 || '').trim();
      const contentType = String(body.contentType || 'application/octet-stream').trim().toLowerCase();

      if (!rawPath || !base64Data) {
        return res.status(400).json({ error: 'INVALID_REQUEST: path and dataBase64 are required.' });
      }
      if (!ALLOWED_UPLOAD_MIMES.has(contentType)) {
        return res.status(400).json({ error: `UNSUPPORTED_MIME_TYPE: "${contentType}" is not allowed.` });
      }

      const propertyId = typeof body.propertyId === 'string' && body.propertyId.trim() ? body.propertyId.trim() : null;
      if (propertyId) {
        if (!SAFE_ID_REGEX.test(propertyId)) {
          return res.status(400).json({ error: 'INVALID_REQUEST: propertyId contains invalid characters.' });
        }
        const propCheck = await isPropertyOwnedByActor(propertyId, auth);
        if (propCheck.exists && !propCheck.owned) {
          return res.status(403).json({ error: 'FORBIDDEN: You do not own this property.' });
        }
      }

      let key: string;
      try {
        key = normalizeAndValidateStorageKey(rawPath);
      } catch (err: any) {
        return res.status(400).json({ error: err?.message || 'Invalid storage path.' });
      }
      if (!(await isStorageKeyAuthorized(key, auth, 'write'))) {
        return res.status(403).json({ error: 'FORBIDDEN: Unauthorized storage upload prefix.' });
      }

      const stripped = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
      const buffer = Buffer.from(stripped, 'base64');
      if (buffer.byteLength > MAX_INLINE_UPLOAD_BYTES) {
        return res.status(413).json({
          error: 'PAYLOAD_TOO_LARGE: Use action=presign-upload for files larger than 4MB.',
        });
      }

      const uploaded = await uploadBufferToNeonStorage(key, buffer, contentType);
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      const publicUrl = isPublicListingMediaKey(key) ? stablePublicAssetUrl(key) : uploaded.url;

      await recordMediaAssetMetadata({
        id: `media_${crypto.randomBytes(8).toString('hex')}`,
        propertyId,
        ownerUid: auth.uid,
        assetType: inferAssetType(contentType, key),
        storageKey: uploaded.key,
        publicUrl,
        mimeType: contentType,
        sizeBytes: uploaded.sizeBytes,
        sha256,
      });

      return res.status(200).json({
        success: true,
        storagePath: uploaded.key,
        url: publicUrl,
        bucket: uploaded.bucket,
        sizeBytes: uploaded.sizeBytes,
        sha256,
      });
    }

    // 4. DELETE OBJECT (Owner or Admin)
    if (action === 'delete') {
      const rawPath = String(body.path || '').trim();
      if (!rawPath) {
        return res.status(400).json({ error: 'INVALID_REQUEST: path is required.' });
      }
      let key: string;
      try {
        key = normalizeAndValidateStorageKey(rawPath);
      } catch (err: any) {
        return res.status(400).json({ error: err?.message || 'Invalid storage path.' });
      }
      if (!(await isStorageKeyAuthorized(key, auth, 'delete'))) {
        return res.status(403).json({ error: 'FORBIDDEN: You can only delete your own storage objects.' });
      }

      await deleteFromNeonStorage(key);
      if (isNeonConfigured()) {
        await ensureNeonSchema();
        const sql = getNeonSql();
        await sql`DELETE FROM media_assets WHERE storage_key = ${key}`;
      }

      return res.status(200).json({ success: true, deleted: true, storagePath: key });
    }

    return res.status(400).json({ error: `UNKNOWN_ACTION: "${action}"` });
  } catch (err: any) {
    console.error('[api/storage]', action, err?.message || err);
    return res.status(500).json({ error: err?.message || 'Storage operation failed' });
  }
}
