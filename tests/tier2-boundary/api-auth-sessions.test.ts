import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import authHandler from '../../api/auth';
import {
  verifyAuthHeaderAsync,
  signAuthToken,
  hashToken,
} from '../../api/_lib/auth';
import { devMemoryStore } from '../../api/_lib/neon';

function makeMockRes() {
  let statusCode = 200;
  let body: any = null;
  const headers: Record<string, string> = {};
  const res = {
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      statusCode = code;
      return {
        json(payload: any) {
          body = payload;
          return payload;
        },
        end(payload?: any) {
          if (payload !== undefined) body = payload;
          return res;
        },
      };
    },
  };
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    headers,
  };
}

describe('Tier 2 — Authentication, Session Revocation & Fail-Closed Security (/api/auth)', () => {
  const dbEnvKeys = ['DATABASE_URL', 'POSTGRES_URL', 'NEON_DATABASE_URL'] as const;
  const savedDbEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of dbEnvKeys) {
      savedDbEnv[k] = process.env[k];
      delete process.env[k];
    }
    devMemoryStore.users.clear();
    devMemoryStore.sessions.clear();
  });

  afterEach(() => {
    for (const k of dbEnvKeys) {
      if (savedDbEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedDbEnv[k];
    }
    vi.restoreAllMocks();
  });

  it('enforces minimum 8-character password and rejects unsafe avatarUrl schemes on registration & update-profile', async () => {
    // 1. Password shorter than 8 characters is rejected with 400
    const shortPwRes = makeMockRes();
    await authHandler(
      {
        method: 'POST',
        url: '/api/auth?action=register',
        headers: {},
        body: {
          email: 'shortpw@hettety.com',
          password: '1234567', // 7 chars
          name: 'Short PW',
        },
      },
      shortPwRes.res
    );
    expect(shortPwRes.statusCode).toBe(400);
    expect(shortPwRes.body.error).toContain('INVALID_PASSWORD');

    // 2. Non-HTTP(S) avatarUrl schemes (javascript:, data:) are rejected on register
    for (const badAvatar of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'ftp://bad/a.png']) {
      const badAvatarRes = makeMockRes();
      await authHandler(
        {
          method: 'POST',
          url: '/api/auth?action=register',
          headers: {},
          body: {
            email: 'avatarcheck@hettety.com',
            password: 'StrongPassword#2026',
            name: 'Bad Avatar',
            avatarUrl: badAvatar,
          },
        },
        badAvatarRes.res
      );
      expect(badAvatarRes.statusCode).toBe(400);
      expect(badAvatarRes.body.error).toContain('INVALID_AVATAR_URL');
    }

    // 3. Valid registration succeeds with 201 and returns session JWT, then update-profile also validates avatarUrl
    const validRes = makeMockRes();
    await authHandler(
      {
        method: 'POST',
        url: '/api/auth?action=register',
        headers: {},
        body: {
          email: 'validuser@hettety.com',
          password: 'StrongPassword#2026',
          name: 'Valid User',
          avatarUrl: 'https://cdn.hettety.com/avatar.png',
        },
      },
      validRes.res
    );
    expect(validRes.statusCode).toBe(201);
    expect(typeof validRes.body.token).toBe('string');

    const profileBadAvatarRes = makeMockRes();
    await authHandler(
      {
        method: 'POST',
        url: '/api/auth?action=update-profile',
        headers: { authorization: `Bearer ${validRes.body.token}` },
        body: { avatarUrl: 'javascript:evil()' },
      },
      profileBadAvatarRes.res
    );
    expect(profileBadAvatarRes.statusCode).toBe(400);
    expect(profileBadAvatarRes.body.error).toContain('INVALID_AVATAR_URL');
  });

  it('fails closed on verifyAuthHeaderAsync and /api/auth?action=me when a session is revoked, expired, suspended, or the user is deleted', async () => {
    const uid = 'usr_session_guard_1';
    const email = 'guard@hettety.com';
    const sid = 'sess_guard_1';

    devMemoryStore.users.set(uid, {
      id: uid,
      email,
      name: 'Guard User',
      role: 'buyer',
      kyc_status: 'verified',
      is_suspended: false,
    });

    const token = signAuthToken({ uid, email, role: 'buyer', sid }, 3600);
    devMemoryStore.sessions.set(sid, {
      id: sid,
      userId: uid,
      tokenHash: hashToken(token),
      expiresAt: Date.now() + 3600_000,
      revokedAt: null,
    });

    // Baseline: valid active user + active session passes
    const activeVerified = await verifyAuthHeaderAsync({
      headers: { authorization: `Bearer ${token}` },
    });
    expect(activeVerified?.uid).toBe(uid);

    // 1. Suspended user -> verifyAuthHeaderAsync returns null and action=me returns 401
    devMemoryStore.users.get(uid)!.is_suspended = true;
    await expect(
      verifyAuthHeaderAsync({ headers: { authorization: `Bearer ${token}` } })
    ).resolves.toBeNull();

    const suspendedMeRes = makeMockRes();
    await authHandler(
      {
        method: 'GET',
        url: '/api/auth?action=me',
        headers: { authorization: `Bearer ${token}` },
      },
      suspendedMeRes.res
    );
    expect(suspendedMeRes.statusCode).toBe(401);

    // Restore user active, then revoke via logout
    devMemoryStore.users.get(uid)!.is_suspended = false;
    const logoutRes = makeMockRes();
    await authHandler(
      {
        method: 'POST',
        url: '/api/auth?action=logout',
        headers: { authorization: `Bearer ${token}` },
        body: {},
      },
      logoutRes.res
    );
    expect(logoutRes.statusCode).toBe(200);

    // 2. Revoked session -> fails closed
    await expect(
      verifyAuthHeaderAsync({ headers: { authorization: `Bearer ${token}` } })
    ).resolves.toBeNull();

    // 3. Expired session -> fails closed
    devMemoryStore.sessions.set(sid, {
      id: sid,
      userId: uid,
      tokenHash: hashToken(token),
      expiresAt: Date.now() - 1000,
      revokedAt: null,
    });
    await expect(
      verifyAuthHeaderAsync({ headers: { authorization: `Bearer ${token}` } })
    ).resolves.toBeNull();

    // 4. Deleted user with non-expired, unrevoked session -> fails closed
    devMemoryStore.sessions.set(sid, {
      id: sid,
      userId: uid,
      tokenHash: hashToken(token),
      expiresAt: Date.now() + 3600_000,
      revokedAt: null,
    });
    devMemoryStore.users.delete(uid);
    await expect(
      verifyAuthHeaderAsync({ headers: { authorization: `Bearer ${token}` } })
    ).resolves.toBeNull();
  });

  it('derives deterministic JWT secret from DATABASE_URL in production when AUTH_JWT_SECRET is unset, and fails closed when no secret seed exists', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAuthSecret = process.env.AUTH_JWT_SECRET;
    const prevJwtSecret = process.env.JWT_SECRET;
    const prevWorkerSecret = process.env.WORKER_SHARED_SECRET;
    const prevDbUrl = process.env.DATABASE_URL;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.AUTH_JWT_SECRET;
      delete process.env.JWT_SECRET;
      delete process.env.WORKER_SHARED_SECRET;
      delete process.env.DATABASE_URL;

      // 1. No AUTH_JWT_SECRET and no DATABASE_URL / WORKER_SHARED_SECRET -> fails closed (never uses DEV fallback)
      expect(() =>
        signAuthToken({ uid: 'u1', email: 'u1@hettety.com', role: 'buyer' }, 3600)
      ).toThrow(/CONFIGURATION_ERROR: AUTH_JWT_SECRET/i);

      // 2. With DATABASE_URL present (standard Vercel + Neon setup) -> derives deterministic secret cleanly
      process.env.DATABASE_URL = 'postgresql://user:pass@ep-demo.eu-central-1.aws.neon.tech/neondb';
      const prodToken = signAuthToken({ uid: 'u1', email: 'u1@hettety.com', role: 'buyer' }, 3600);
      expect(prodToken.split('.')).toHaveLength(3);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevAuthSecret === undefined) delete process.env.AUTH_JWT_SECRET;
      else process.env.AUTH_JWT_SECRET = prevAuthSecret;
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
      if (prevWorkerSecret === undefined) delete process.env.WORKER_SHARED_SECRET;
      else process.env.WORKER_SHARED_SECRET = prevWorkerSecret;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
    }
  });
});
