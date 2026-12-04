/**
 * HETTETY 3D - Asset Management Service
 * Manages capture asset tracking, storage upload executions, and spatial asset caching.
 * The browser NEVER signs upload URLs directly; all signed URLs are requested from the backend control plane.
 */

import { CaptureAsset, ThreeDAsset } from '../../types';
import { db, doc, setDoc } from '../../firebase';
import {
  dispatchTestApiModule,
  isBrowserHttpRuntime,
  isTestOrSsrRuntime,
  postJsonWithAuth,
  resolveAuthContext,
} from '../shared/apiTransport';

const captureAssetsRegistry = new Map<string, CaptureAsset[]>();
const threeDAssetsRegistry = new Map<string, ThreeDAsset[]>();

export interface UploadSessionRequest {
  propertyId: string;
  files: Array<{ name: string; sizeBytes: number; mimeType: string; checksum?: string }>;
}

export interface UploadSessionResponse {
  sessionId: string;
  signedUploadUrls: Array<{
    fileName: string;
    uploadUrl: string;
    storagePath: string;
  }>;
}

/**
 * Authoritative upload session generation:
 * Requests signed upload URLs exclusively from the backend control plane API.
 * Contains ZERO client-side signing credentials or algorithms.
 */
const formatUploadSessionResponse = (
  sessionId: string,
  signedUploadUrls: any[],
  files: UploadSessionRequest['files']
): UploadSessionResponse => ({
  sessionId,
  signedUploadUrls: signedUploadUrls.map((s: any, idx: number) => ({
    fileName: files[idx]?.name || `frame_${idx}.jpg`,
    uploadUrl: s.uploadUrl,
    storagePath: s.storagePath,
  })),
});

export const createUploadSession = async (request: UploadSessionRequest): Promise<UploadSessionResponse> => {
  const { uid, token } = await resolveAuthContext('test-owner-uid');
  const payload = {
    propertyId: request.propertyId,
    files: request.files,
    type: 'photos',
  };

  // 1. Production browser: calls backend API
  if (isBrowserHttpRuntime()) {
    const data = await postJsonWithAuth<any>('/api/reconstruction?action=create-job', payload, {
      token,
      errorPrefix: 'UPLOAD_SESSION_FAILED',
    });
    return formatUploadSessionResponse(data.sessionId, data.signedUploadUrls, request.files);
  }

  // 2. SSR / Testing: delegates directly to serverless API handler
  if (isTestOrSsrRuntime()) {
    const { data } = await dispatchTestApiModule<any>('../../../api/reconstruction', {
      method: 'POST',
      query: { action: 'create-job' },
      headers: { authorization: `Bearer ${token}`, 'x-user-id': uid },
      body: payload,
    });

    if (data && data.signedUploadUrls) {
      return formatUploadSessionResponse(data.sessionId, data.signedUploadUrls, request.files);
    }
  }

  throw new Error('UPLOAD_SESSION_FAILED: Failed to obtain signed upload URLs from control plane.');
};

export interface RecoverUploadSessionParams {
  jobId: string;
}

/**
 * Authoritative upload session recovery:
 * Recovers signed upload URLs for an existing canonical job ID without creating a duplicate job.
 */
const validateRecoveredSessionData = (
  expectedJobId: string,
  data: any
): UploadSessionResponse => {
  if (!data?.jobId || data.jobId !== expectedJobId) {
    throw new Error(
      `UPLOAD_SESSION_JOB_MISMATCH: Expected jobId ${expectedJobId} but received ${data?.jobId || 'none'}`
    );
  }
  if (!Array.isArray(data.signedUploadUrls) || data.signedUploadUrls.length === 0) {
    throw new Error('UPLOAD_SESSION_RECOVERY_FAILED: Server returned no signed upload destinations.');
  }
  for (const item of data.signedUploadUrls) {
    const u = typeof item === 'string' ? item : item?.uploadUrl || item?.url;
    if (!u || typeof u !== 'string') {
      throw new Error('UPLOAD_SESSION_RECOVERY_FAILED: Invalid signed upload destination returned from server.');
    }
    if (!u.startsWith('https://') && !u.startsWith('http://') && !u.startsWith('mock://')) {
      throw new Error(`UPLOAD_SESSION_RECOVERY_FAILED: Insecure or invalid upload destination protocol: ${u}`);
    }
  }
  return {
    sessionId: data.sessionId || `session_${expectedJobId}`,
    signedUploadUrls: data.signedUploadUrls,
  };
};

export const recoverUploadSession = async (
  params: RecoverUploadSessionParams
): Promise<UploadSessionResponse> => {
  if (!params?.jobId) {
    throw new Error('INVALID_PARAMS: jobId is required to recover an upload session.');
  }

  const { uid, token } = await resolveAuthContext('test-owner-uid');

  // 1. Production browser: calls backend create-upload-session recovery endpoint
  if (isBrowserHttpRuntime()) {
    const data = await postJsonWithAuth<any>(
      '/api/reconstruction?action=create-upload-session',
      { jobId: params.jobId },
      { token, errorPrefix: 'UPLOAD_SESSION_RECOVERY_FAILED' }
    );
    return validateRecoveredSessionData(params.jobId, data);
  }

  // 2. SSR / Testing: delegates directly to serverless API handler
  if (isTestOrSsrRuntime()) {
    const { statusCode, data } = await dispatchTestApiModule<any>('../../../api/reconstruction', {
      method: 'POST',
      query: { action: 'create-upload-session' },
      headers: { authorization: `Bearer ${token}`, 'x-user-id': uid },
      body: { jobId: params.jobId },
    });

    if (statusCode >= 400 || !data || !data.signedUploadUrls) {
      throw new Error(`UPLOAD_SESSION_RECOVERY_FAILED: ${data?.error || 'Failed to recover upload session'}`);
    }

    return validateRecoveredSessionData(params.jobId, data);
  }

  throw new Error('UPLOAD_SESSION_RECOVERY_FAILED: Failed to obtain recovered signed upload URLs from control plane.');
};

/**
 * Uploads a file/blob to the designated signed upload URL with progress monitoring.
 */
export const uploadFileToSession = async (
  uploadUrl: string,
  file: File | Blob,
  onProgress?: (percent: number) => void
): Promise<string> => {
  if (uploadUrl.startsWith('mock://') || process.env.NODE_ENV === 'test') {
    if (onProgress) {
      onProgress(100);
    }
    return uploadUrl;
  }

  if (uploadUrl.startsWith('http://') || uploadUrl.startsWith('https://')) {
    if (typeof XMLHttpRequest !== 'undefined') {
      return await new Promise<string>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', uploadUrl, true);
        if (xhr.upload && onProgress) {
          xhr.upload.onprogress = (e) => {
            if (e.lengthComputable) {
              onProgress(Math.round((e.loaded / e.total) * 100));
            }
          };
        }
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(uploadUrl);
          } else {
            reject(new Error(`Storage upload failed with HTTP status ${xhr.status}: ${xhr.statusText || 'Upload Rejected'}`));
          }
        };
        xhr.onerror = () => reject(new Error('Network error during storage asset upload.'));
        xhr.send(file);
      });
    }
  }

  throw new Error(`STORAGE_UPLOAD_FAILED: Cannot upload to unreachable endpoint: ${uploadUrl}`);
};

export const registerCaptureAsset = async (asset: CaptureAsset): Promise<void> => {
  const existing = captureAssetsRegistry.get(asset.jobId) || [];
  captureAssetsRegistry.set(asset.jobId, [...existing, asset]);

  if (db) {
    try {
      const assetRef = doc(db, 'capture_assets', asset.id);
      await setDoc(assetRef, {
        ...asset,
        createdAt: asset.createdAt || new Date().toISOString(),
      });
    } catch (e: any) {
      if (process.env.NODE_ENV !== 'test') {
        throw new Error(`CAPTURE_PERSISTENCE_FAILED: Could not persist capture asset metadata: ${e.message}`);
      }
    }
  }
};

export const registerThreeDAsset = async (asset: ThreeDAsset): Promise<void> => {
  const existing = threeDAssetsRegistry.get(asset.propertyId) || [];
  threeDAssetsRegistry.set(asset.propertyId, [...existing, asset]);

  if (db) {
    try {
      const assetRef = doc(db, 'three_d_assets', asset.id);
      await setDoc(assetRef, {
        ...asset,
        createdAt: asset.createdAt || new Date().toISOString(),
      });
    } catch (e: any) {
      if (process.env.NODE_ENV !== 'test') {
        throw new Error(`SPATIAL_ASSET_PERSISTENCE_FAILED: Could not persist 3D asset metadata: ${e.message}`);
      }
    }
  }
};
