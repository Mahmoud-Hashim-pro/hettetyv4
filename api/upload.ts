/**
 * POST /api/upload — HETTETY Signed Upload Minter API
 * Production-hardened upload authorization service conforming to API_CONTRACTS.md & SYSTEM_ARCHITECTURE.md.
 * Enforces strict property ownership verification, SSRF defense, path traversal sanitization,
 * Content-Type whitelisting (images & mp4), and signed upload session expiration.
 */

import crypto from 'crypto';
import {
  authenticateRequest,
  validatePropertyOwnership,
} from './_lib/reconstructionAuth.js';
import {
  MAX_UPLOAD_FILES_PER_SESSION,
  validateUploadManifestFiles,
  generateV4SignedUploadUrl,
} from './_lib/uploadPolicy.js';
import { parseJsonBodyStrict, SAFE_ID_REGEX } from './_lib/validation.js';

export default async function handler(req: any, res: any) {
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const parsedBody = parseJsonBodyStrict(req);
    if (!parsedBody.ok) {
      return res.status(400).json({ error: parsedBody.error });
    }
    const body = parsedBody.data;
    const action = req.query?.action || body.action || 'create-upload-session';
    if (action !== 'create-upload-session') {
      return res.status(400).json({ error: `INVALID_ACTION: Unknown action '${action}'. Expected 'create-upload-session'.` });
    }

    // 1. Authenticate Request
    const auth = await authenticateRequest(req);
    if (auth.isWorker) {
      return res.status(403).json({ error: 'FORBIDDEN: Worker tokens are not authorized to create upload sessions.' });
    }

    const { propertyId, jobId, files, type } = body;

    // 2. SSRF & Path Traversal Parameter Defenses
    if (!propertyId || typeof propertyId !== 'string') {
      return res.status(400).json({ error: 'INVALID_REQUEST: propertyId string is required.' });
    }
    if (!SAFE_ID_REGEX.test(propertyId)) {
      return res.status(400).json({ error: 'INVALID_REQUEST: propertyId contains invalid characters or path traversal sequences.' });
    }

    const effectiveJobId = jobId && typeof jobId === 'string'
      ? jobId
      : `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    if (!SAFE_ID_REGEX.test(effectiveJobId)) {
      return res.status(400).json({ error: 'INVALID_REQUEST: jobId contains invalid characters or path traversal sequences.' });
    }

    if (!files || !Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'INVALID_REQUEST: files non-empty array is required.' });
    }

    if (files.length > MAX_UPLOAD_FILES_PER_SESSION) {
      return res.status(400).json({ error: `INVALID_REQUEST: Maximum ${MAX_UPLOAD_FILES_PER_SESSION} files allowed per upload session.` });
    }

    // 3. Strict Property Ownership Verification
    const ownership = await validatePropertyOwnership(propertyId, auth.uid, auth.isAdmin);
    if (!ownership.allowed) {
      return res.status(ownership.status || 403).json({ error: ownership.reason || 'FORBIDDEN: You do not own this property.' });
    }

    // 4. Content-Type Whitelisting & Path Traversal Sanitization
    const validation = validateUploadManifestFiles(files, {
      type,
      rejectTraversalInFilename: true,
    });
    if (!validation.ok) {
      return res.status(validation.status).json({ error: validation.error });
    }

    const bucket = process.env.GCS_BUCKET_NAME || 'hettety-spatial-assets';
    const sessionExpiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(); // 2-hour session limit

    const destinations: Array<{
      name: string;
      storagePath: string;
      uploadUrl: string;
      expiresAt: string;
      sizeBytes: number;
    }> = [];

    const signedUploadUrls: Array<{
      id: string;
      uploadUrl: string;
      storagePath: string;
      fileName: string;
      sizeBytes: number;
    }> = [];

    for (const file of validation.files) {
      // Canonical storage path guaranteed under properties/{propertyId}/uploads/{jobId}/{safeName}
      const storagePath = `properties/${propertyId}/uploads/${effectiveJobId}/${file.safeName}`;

      // 5. Generate Signed V4 Upload URL (15-minute expiration)
      const signed = generateV4SignedUploadUrl(bucket, storagePath, file.contentType, 900);

      destinations.push({
        name: file.safeName,
        storagePath,
        uploadUrl: signed.uploadUrl,
        expiresAt: signed.expiresAt,
        sizeBytes: file.sizeBytes,
      });

      signedUploadUrls.push({
        id: `cap-${effectiveJobId}-${file.index}`,
        uploadUrl: signed.uploadUrl,
        storagePath,
        fileName: file.safeName,
        sizeBytes: file.sizeBytes,
      });
    }

    return res.status(200).json({
      success: true,
      sessionId: `session_${effectiveJobId}`,
      jobId: effectiveJobId,
      uploadSessionExpiresAt: sessionExpiresAt,
      destinations,
      signedUploadUrls,
    });
  } catch (err: any) {
    if (err?.message?.includes('AUTHENTICATION_REQUIRED')) {
      return res.status(401).json({ error: err.message });
    }
    console.error('[api/upload] Error:', err);
    return res.status(500).json({ error: err?.message || 'INTERNAL_SERVER_ERROR' });
  }
}
