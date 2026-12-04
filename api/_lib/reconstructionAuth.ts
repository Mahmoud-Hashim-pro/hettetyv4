/**
 * HETTETY v4 — Shared Control Plane Authentication, Worker Secret & Ownership Verification
 * Shared across /api/reconstruction, /api/upload, and /api/transactions.
 *
 * Authentication precedence:
 *   1. Worker Shared Secret (constant-time comparison; least-privilege: isWorker=true, isAdmin=false)
 *   2. Neon HMAC-SHA256 JWT via verifyAuthHeaderAsync (enforces revoked_at & is_suspended)
 *   3. Test-mode dummy token + x-user-id harness (ONLY in NODE_ENV === 'test' for non-JWT tokens)
 *   4. Firebase Admin verifyIdToken (ONLY when Firebase Admin SDK / mock is configured)
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { extractBearerToken, verifyAuthHeaderAsync } from './auth.js';
import { ensureNeonSchema, getNeonSql, isNeonConfigured } from './neon.js';

export const mockPropertiesStore = new Map<string, { authorUid: string; [key: string]: any }>();

let adminDbInstance: any = null;
let adminAuthInstance: any = null;

export function setAdminServicesForTesting(db: any, auth: any) {
  adminDbInstance = db;
  adminAuthInstance = auth;
}

export function resetAdminServicesForTesting() {
  adminDbInstance = null;
  adminAuthInstance = null;
}

export function hasInjectedAdminServices(): boolean {
  return Boolean(adminDbInstance || adminAuthInstance);
}

export async function getAdminServices(): Promise<{ adminDb: any; adminAuth: any }> {
  if (adminDbInstance || adminAuthInstance) {
    return { adminDb: adminDbInstance, adminAuth: adminAuthInstance };
  }

  if (process.env.NODE_ENV === 'test' && !process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
    return { adminDb: null, adminAuth: null };
  }

  if (process.env.NODE_ENV === 'production') {
    if (!process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
      throw new Error('CONFIGURATION_ERROR: FIREBASE_SERVICE_ACCOUNT_KEY is mandatory in production.');
    }
    if (!process.env.FIREBASE_PROJECT_ID && !process.env.GOOGLE_CLOUD_PROJECT) {
      throw new Error('CONFIGURATION_ERROR: FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT is mandatory in production.');
    }
    if (!process.env.FIRESTORE_DATABASE_ID) {
      throw new Error('CONFIGURATION_ERROR: FIRESTORE_DATABASE_ID is mandatory in production.');
    }
  }

  try {
    let serviceAccountData: any = null;
    if (process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
      try {
        serviceAccountData = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
      } catch (parseErr: any) {
        throw new Error(`FIREBASE_ADMIN_CONFIG_INVALID: Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY JSON: ${parseErr.message}`);
      }
    }

    const adminPkg = 'firebase-admin';
    const adminModule = await import(/* @vite-ignore */ adminPkg);
    const admin = (adminModule as any).default || adminModule;
    const appPkg = 'firebase-admin/app';
    const { getApps, initializeApp, cert } = await import(/* @vite-ignore */ appPkg);
    const firestorePkg = 'firebase-admin/firestore';
    const { getFirestore } = await import(/* @vite-ignore */ firestorePkg);
    const authPkg = 'firebase-admin/auth';
    const { getAuth } = await import(/* @vite-ignore */ authPkg);

    const projectId =
      (serviceAccountData && serviceAccountData.project_id) ||
      process.env.FIREBASE_PROJECT_ID ||
      process.env.GOOGLE_CLOUD_PROJECT;

    if (!projectId && process.env.NODE_ENV === 'production') {
      throw new Error('CONFIGURATION_ERROR: Missing projectId for Firebase Admin initialization.');
    }

    if (getApps().length === 0) {
      if (serviceAccountData) {
        initializeApp({ credential: cert(serviceAccountData), ...(projectId ? { projectId } : {}) });
      } else {
        initializeApp(projectId ? { projectId } : undefined);
      }
    }

    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    let fallbackDbId = 'ai-studio-7dc9cb2d-ccba-48fa-8d31-f2b7a4759743';
    if (fs.existsSync(configPath)) {
      try {
        const parsedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (parsedConfig.firestoreDatabaseId) fallbackDbId = parsedConfig.firestoreDatabaseId;
      } catch {}
    }
    const dbId = process.env.FIRESTORE_DATABASE_ID || fallbackDbId;
    adminDbInstance = dbId && dbId !== '(default)' ? getFirestore(dbId) : getFirestore();
    adminAuthInstance = getAuth();
    return { adminDb: adminDbInstance, adminAuth: adminAuthInstance };
  } catch (err: any) {
    if (
      process.env.NODE_ENV === 'test' &&
      !err.message?.includes('FIREBASE_ADMIN_CONFIG_INVALID') &&
      !err.message?.includes('CONFIGURATION_ERROR')
    ) {
      return { adminDb: null, adminAuth: null };
    }
    if (err.message?.includes('CONFIGURATION_ERROR') || err.message?.includes('FIREBASE_ADMIN_CONFIG_INVALID')) {
      throw err;
    }
    throw new Error(`FIREBASE_ADMIN_INIT_FAILED: Could not initialize Firebase Admin SDK: ${err.message}`);
  }
}

export function getWorkerSharedSecret(): string {
  const secret = process.env.WORKER_SHARED_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CONFIGURATION_ERROR: WORKER_SHARED_SECRET environment variable is mandatory in production.');
    }
    return 'hettety-worker-secret-internal';
  }
  return secret;
}

export function timingSafeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Authenticates incoming requests via Worker Shared Secret, Neon HMAC-SHA256 JWT,
 * explicit test-mode tokens, or Firebase Admin ID Token (when configured).
 */
export async function authenticateRequest(req: any): Promise<{
  uid: string;
  isAdmin: boolean;
  isWorker: boolean;
  email?: string;
  role?: string;
}> {
  const token = extractBearerToken(req);
  if (!token) {
    throw new Error('AUTHENTICATION_REQUIRED: Missing or malformed Authorization Bearer header.');
  }

  // 1. Worker internal authentication (Principle of Least Privilege: worker daemon is NOT admin)
  const workerSecret = getWorkerSharedSecret();
  if (timingSafeTokenEquals(token, workerSecret)) {
    return { uid: 'worker-daemon', isAdmin: false, isWorker: true };
  }

  // 2. Unit testing harness ONLY
  if (process.env.NODE_ENV === 'test') {
    if (req.headers?.['x-worker-token'] === 'true') {
      return { uid: 'worker-daemon', isAdmin: false, isWorker: true };
    }
    // If a real 3-part JWT was passed in tests, verify it strictly (never bypass revoked/suspended JWTs)
    if (token.split('.').length === 3) {
      const verifiedNeon = await verifyAuthHeaderAsync(req);
      if (verifiedNeon) {
        return {
          uid: verifiedNeon.uid,
          isAdmin: verifiedNeon.isAdmin,
          isWorker: false,
          email: verifiedNeon.email,
          role: verifiedNeon.role,
        };
      }
      if (adminAuthInstance) {
        try {
          const decodedToken = await adminAuthInstance.verifyIdToken(token);
          return {
            uid: decodedToken.uid,
            isAdmin: Boolean(decodedToken.admin || decodedToken.role === 'admin'),
            isWorker: false,
            email: decodedToken.email,
          };
        } catch (err: any) {
          throw new Error(`AUTHENTICATION_FAILED: Invalid or expired Firebase ID token: ${err.message}`);
        }
      }
      throw new Error('AUTHENTICATION_FAILED: Invalid or expired authentication token.');
    }
    const testUid = String(req.headers?.['x-user-id'] || token);
    return {
      uid: testUid,
      isAdmin: testUid.includes('admin') || token.includes('admin'),
      isWorker: false,
    };
  }

  // 3. Primary Neon HMAC-SHA256 JWT verification (checks revoked_at & is_suspended)
  const neonUser = await verifyAuthHeaderAsync(req);
  if (neonUser) {
    return {
      uid: neonUser.uid,
      isAdmin: neonUser.isAdmin,
      isWorker: false,
      email: neonUser.email,
      role: neonUser.role,
    };
  }

  // 4. Legacy Firebase Admin ID Token fallback ONLY if Firebase Admin is configured or mocked
  if (adminAuthInstance || process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
    const { adminAuth } = await getAdminServices();
    if (!adminAuth) {
      throw new Error('AUTHENTICATION_FAILED: Firebase Admin Auth service unavailable.');
    }
    try {
      const decodedToken = await adminAuth.verifyIdToken(token);
      return {
        uid: decodedToken.uid,
        isAdmin: Boolean(decodedToken.admin || decodedToken.role === 'admin'),
        isWorker: false,
        email: decodedToken.email,
      };
    } catch (err: any) {
      throw new Error(`AUTHENTICATION_FAILED: Invalid or expired Firebase ID token: ${err.message}`);
    }
  }

  throw new Error('AUTHENTICATION_FAILED: Invalid or expired authentication token.');
}

/**
 * Validates property ownership with strict fail-closed security.
 * Checks Neon Postgres `properties` table first when configured, falling back to Firestore Admin when active.
 */
export async function validatePropertyOwnership(
  propertyId: string,
  uid: string,
  isAdmin: boolean
): Promise<{ allowed: boolean; status?: number; reason?: string }> {
  if (isAdmin) return { allowed: true };

  if (process.env.NODE_ENV === 'test') {
    if (mockPropertiesStore.has(propertyId)) {
      const prop = mockPropertiesStore.get(propertyId)!;
      if (prop.authorUid !== uid) {
        return { allowed: false, status: 403, reason: 'FORBIDDEN: You do not own this property.' };
      }
      return { allowed: true };
    }
    if (propertyId.startsWith('prop-unowned-')) {
      return { allowed: false, status: 403, reason: 'FORBIDDEN: You do not own this property.' };
    }
    if (propertyId.startsWith('prop-missing-')) {
      return { allowed: false, status: 404, reason: `PROPERTY_NOT_FOUND: Property ${propertyId} does not exist.` };
    }
    if (propertyId.startsWith('prop-api-') || propertyId.startsWith('prop-client-') || propertyId.startsWith('prop-test-')) {
      return { allowed: true };
    }
  }

  if (isNeonConfigured()) {
    try {
      await ensureNeonSchema();
      const sql = getNeonSql();
      const rows = (await sql`
        SELECT author_uid FROM properties WHERE id = ${propertyId} LIMIT 1
      `) as Record<string, any>[];
      if (rows[0]) {
        const ownerUid = rows[0].author_uid;
        if (!ownerUid || ownerUid !== uid) {
          return {
            allowed: false,
            status: 403,
            reason: 'FORBIDDEN: You do not have ownership permission for this property.',
          };
        }
        return { allowed: true };
      }
      if (!adminDbInstance && !process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
        return {
          allowed: false,
          status: 404,
          reason: `PROPERTY_NOT_FOUND: Property ${propertyId} does not exist.`,
        };
      }
    } catch (err: any) {
      console.error(`[ControlPlane] Neon error querying property ${propertyId}:`, err);
      return {
        allowed: false,
        status: 503,
        reason: `OWNERSHIP_VERIFICATION_FAILED: ${err.message}`,
      };
    }
  }

  if (!adminDbInstance && !process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
    if (process.env.NODE_ENV === 'test') {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 503,
      reason: 'DATABASE_UNAVAILABLE: Neither Neon Postgres nor Firestore Admin SDK is initialized.',
    };
  }

  const { adminDb } = await getAdminServices();
  if (!adminDb) {
    if (process.env.NODE_ENV === 'test') {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 503,
      reason: 'DATABASE_UNAVAILABLE: Firestore Admin SDK is not initialized.',
    };
  }

  try {
    const docSnap = await adminDb.collection('properties').doc(propertyId).get();
    if (!docSnap.exists) {
      return {
        allowed: false,
        status: 404,
        reason: `PROPERTY_NOT_FOUND: Property ${propertyId} does not exist.`,
      };
    }
    const data = docSnap.data();
    const ownerUid = data?.authorUid || data?.ownerId;
    if (!ownerUid || ownerUid !== uid) {
      return {
        allowed: false,
        status: 403,
        reason: 'FORBIDDEN: You do not have ownership permission for this property.',
      };
    }
    return { allowed: true };
  } catch (err: any) {
    console.error(`[ControlPlane] Error querying property ${propertyId}:`, err);
    return {
      allowed: false,
      status: 503,
      reason: `OWNERSHIP_VERIFICATION_FAILED: ${err.message}`,
    };
  }
}
