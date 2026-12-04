/**
 * HETTETY Shared Media & Document Upload Service
 * Centralizes client-side image compression, Neon Object Storage uploads with timeout,
 * inline data-URL fallbacks for small assets, and best-effort storage cleanup.
 */

import imageCompression from 'browser-image-compression';
import { auth, storage, ref, uploadBytes, getDownloadURL, deleteObject } from '../../firebase';

export const STORAGE_PROBE_MS = 8000;
export const STORAGE_MS_PER_MB = 20000;
export const MAX_INLINE_FALLBACK_DOCUMENT_BYTES = 1_200_000;

export const computeUploadDeadline = (bytes: number): number =>
  STORAGE_PROBE_MS + Math.ceil(bytes / (1024 * 1024)) * STORAGE_MS_PER_MB;

export const withStorageTimeout = <T,>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('storage-timeout')), ms)),
  ]);

/** A timeout means a slow network, not missing object storage. */
export const isMissingStorageBucket = (err: unknown): boolean =>
  (err as Error)?.message !== 'storage-timeout';

export const fileToDataUrl = (file: Blob): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });

export interface ImageCompressionOptions {
  maxSizeMB: number;
  maxWidthOrHeight: number;
  useWebWorker?: boolean;
}

export const DEFAULT_INLINE_IMAGE_COMPRESSION: ImageCompressionOptions = {
  maxSizeMB: 0.14,
  maxWidthOrHeight: 1080,
  useWebWorker: true,
};

export function sanitizeStorageFileName(originalName: string): string {
  return originalName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
}

export function buildStorageObjectPath(prefix: string, originalName: string): string {
  const safeName = sanitizeStorageFileName(originalName);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}/${Date.now()}_${rand}_${safeName}`;
}

export async function uploadBlobToObjectStorage(
  storagePath: string,
  file: Blob,
  deadlineMs = computeUploadDeadline(file.size)
): Promise<string> {
  const storageRef = ref(storage, storagePath);
  await withStorageTimeout(uploadBytes(storageRef, file), deadlineMs);
  return getDownloadURL(storageRef);
}

export async function compressImageSafe(
  file: File,
  options: ImageCompressionOptions
): Promise<File> {
  try {
    return (await imageCompression(file, options)) as File;
  } catch (err) {
    console.warn('Image compression failed, using original file:', err);
    return file;
  }
}

export async function storeImageWithFallback(params: {
  file: File;
  storagePrefix: string;
  compression: ImageCompressionOptions;
  inlineCompression?: ImageCompressionOptions;
  skipStorage?: boolean;
  onStorageUnavailable?: () => void;
}): Promise<string> {
  const {
    file,
    storagePrefix,
    compression,
    inlineCompression = DEFAULT_INLINE_IMAGE_COMPRESSION,
    skipStorage = false,
    onStorageUnavailable,
  } = params;

  if (!skipStorage) {
    try {
      const compressed = await imageCompression(file, compression);
      const storagePath = buildStorageObjectPath(storagePrefix, file.name);
      return await uploadBlobToObjectStorage(storagePath, compressed);
    } catch (err) {
      console.warn('Object storage upload failed — falling back to inline base64', err);
      if (isMissingStorageBucket(err)) {
        onStorageUnavailable?.();
      }
    }
  }

  const compact = await imageCompression(file, inlineCompression);
  return fileToDataUrl(compact);
}

export async function storeDocumentWithFallback(params: {
  file: File;
  storagePrefix: string;
  inlineCompression?: ImageCompressionOptions;
  skipStorage?: boolean;
  maxInlineBytes?: number;
  compressImagesBeforeUpload?: ImageCompressionOptions;
  onStorageUnavailable?: () => void;
}): Promise<string> {
  const {
    file,
    storagePrefix,
    inlineCompression = DEFAULT_INLINE_IMAGE_COMPRESSION,
    skipStorage = false,
    maxInlineBytes = MAX_INLINE_FALLBACK_DOCUMENT_BYTES,
    compressImagesBeforeUpload,
    onStorageUnavailable,
  } = params;

  const uploadCandidate =
    compressImagesBeforeUpload && file.type.startsWith('image/')
      ? await compressImageSafe(file, compressImagesBeforeUpload)
      : file;

  if (!skipStorage) {
    try {
      const storagePath = buildStorageObjectPath(storagePrefix, uploadCandidate.name || file.name);
      return await uploadBlobToObjectStorage(storagePath, uploadCandidate);
    } catch (err) {
      console.warn('Storage document upload failed — inline fallback', err);
      if (isMissingStorageBucket(err)) {
        onStorageUnavailable?.();
      } else {
        throw err;
      }
    }
  }

  if (file.type.startsWith('image/')) {
    const compressed = await imageCompression(uploadCandidate, inlineCompression);
    return fileToDataUrl(compressed);
  }
  if (file.size > maxInlineBytes) {
    throw new Error('Document exceeds 1.2MB inline fallback limit without Object Storage.');
  }
  return fileToDataUrl(file);
}

export async function deleteUploadedMediaUrl(
  url: string | null | undefined,
  pathExtractor: (rawUrl: string) => string | null
): Promise<void> {
  if (!url) return;
  const objectPath = pathExtractor(url);
  if (!objectPath) return;
  try {
    await deleteObject(ref(storage, objectPath));
  } catch (err) {
    console.warn('Could not delete removed object from storage:', objectPath, err);
  }
}

export function getCurrentStorageUid(): string {
  return auth?.currentUser?.uid || 'anonymous';
}
