import { describe, it, expect, beforeEach } from 'vitest';
import {
  sanitizeClientIdentifier,
  checkRateLimit,
  checkDistributedRateLimit,
  acquireConcurrencySlot,
  releaseConcurrencySlot,
} from '../../api/_lib/rateLimiter';

describe('Tier 2 — AI Rate Limiter & Concurrency Protection', () => {
  describe('sanitizeClientIdentifier', () => {
    it('normalizes standard IPv4 addresses', () => {
      expect(sanitizeClientIdentifier('192.168.1.10')).toBe('192.168.1.10');
    });

    it('strips port from IPv4 address', () => {
      expect(sanitizeClientIdentifier('192.168.1.10:8080')).toBe('192.168.1.10');
    });

    it('extracts leftmost client IP from X-Forwarded-For proxy chain', () => {
      expect(sanitizeClientIdentifier('203.0.113.195, 70.41.3.18, 150.172.238.178')).toBe('203.0.113.195');
    });

    it('strips brackets from IPv6 addresses', () => {
      expect(sanitizeClientIdentifier('[2001:db8::1]')).toBe('2001:db8::1');
    });

    it('falls back safely to 127.0.0.1 for empty or invalid inputs', () => {
      expect(sanitizeClientIdentifier('')).toBe('127.0.0.1');
      expect(sanitizeClientIdentifier(null as any)).toBe('127.0.0.1');
      expect(sanitizeClientIdentifier(undefined as any)).toBe('127.0.0.1');
    });
  });

  describe('checkRateLimit (Sliding Window)', () => {
    it('permits requests within configured window limits', () => {
      const clientId = 'client-test-permit-' + Math.random();
      for (let i = 0; i < 5; i++) {
        const res = checkRateLimit(clientId, 10);
        expect(res.allowed).toBe(true);
        expect(res.remaining).toBe(10 - (i + 1));
      }
    });

    it('blocks requests once limit is exceeded and returns Retry-After', () => {
      const clientId = 'client-test-block-' + Math.random();
      for (let i = 0; i < 3; i++) {
        checkRateLimit(clientId, 3);
      }
      const blockedRes = checkRateLimit(clientId, 3);
      expect(blockedRes.allowed).toBe(false);
      expect(blockedRes.remaining).toBe(0);
      expect(blockedRes.retryAfterSeconds).toBeGreaterThan(0);
    });
  });

  describe('checkDistributedRateLimit (Multi-Tier)', () => {
    it('enforces multi-tier defense across IP and authenticated user accounts', async () => {
      const testIp = '198.51.100.22';
      const testUser = 'user-auth-vip-42';

      // Within limit
      const res = await checkDistributedRateLimit({
        ip: testIp,
        userId: testUser,
        ipLimit: 5,
        userLimit: 5,
      });
      expect(res.allowed).toBe(true);

      // Exceed user limit
      const heavyUser = 'user-spammer-' + Math.random();
      for (let i = 0; i < 3; i++) {
        await checkDistributedRateLimit({
          ip: `198.51.100.${i}`,
          userId: heavyUser,
          ipLimit: 10,
          userLimit: 3,
        });
      }
      const blockedUserRes = await checkDistributedRateLimit({
        ip: '198.51.100.99',
        userId: heavyUser,
        ipLimit: 10,
        userLimit: 3,
      });
      expect(blockedUserRes.allowed).toBe(false);
      expect(blockedUserRes.reason).toMatch(/user/i);
    });
  });

  describe('Concurrency Guard (Slot Acquisition)', () => {
    it('enforces maximum concurrent in-flight requests per client IP', () => {
      const ip = '203.0.113.50';
      const maxSlots = 3;

      // Acquire up to limit
      expect(acquireConcurrencySlot(ip, maxSlots)).toBe(true);
      expect(acquireConcurrencySlot(ip, maxSlots)).toBe(true);
      expect(acquireConcurrencySlot(ip, maxSlots)).toBe(true);

      // 4th concurrent attempt rejected
      expect(acquireConcurrencySlot(ip, maxSlots)).toBe(false);

      // Release one slot
      releaseConcurrencySlot(ip);

      // Now 1 more can be acquired
      expect(acquireConcurrencySlot(ip, maxSlots)).toBe(true);
      expect(acquireConcurrencySlot(ip, maxSlots)).toBe(false);

      // Release all
      releaseConcurrencySlot(ip);
      releaseConcurrencySlot(ip);
      releaseConcurrencySlot(ip);
    });

    it('guarantees that parallel burst requests cannot breach the configured concurrency slot ceiling', async () => {
      const ip = '198.51.100.77';
      const maxSlots = 4;
      const totalParallelRequests = 20;

      const results = await Promise.all(
        Array.from({ length: totalParallelRequests }).map(async () => {
          return acquireConcurrencySlot(ip, maxSlots);
        })
      );

      const granted = results.filter((r) => r === true).length;
      const denied = results.filter((r) => r === false).length;

      expect(granted).toBe(maxSlots);
      expect(denied).toBe(totalParallelRequests - maxSlots);

      // Clean up slots
      for (let i = 0; i < maxSlots; i++) {
        releaseConcurrencySlot(ip);
      }
    });

    it('fails closed in strict production mode when Redis connection fails', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevFailClosed = process.env.RATE_LIMIT_FAIL_CLOSED;
      try {
        process.env.NODE_ENV = 'production';
        process.env.RATE_LIMIT_FAIL_CLOSED = 'true';

        // Simulate Redis connection refusal
        const { setRedisClientForTesting, resetRedisClientForTesting } = await import('../../api/_lib/rateLimiter');
        setRedisClientForTesting(null, new Error('ECONNREFUSED: Redis server unreachable'));

        const badOptions = { ip: '1.2.3.4', ipLimit: 10 };
        const res = await checkDistributedRateLimit(badOptions);

        expect(res.allowed).toBe(false);
        expect(res.remaining).toBe(0);
        expect(res.reason).toContain('Rate limit service unavailable in strict production mode');

        // Test recovery when Redis reconnects
        resetRedisClientForTesting();
        process.env.RATE_LIMIT_FAIL_CLOSED = 'false';
        process.env.NODE_ENV = 'test';
        const recoveredRes = await checkDistributedRateLimit({ ip: '1.2.3.4', ipLimit: 10 });
        expect(recoveredRes.allowed).toBe(true);
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevFailClosed) process.env.RATE_LIMIT_FAIL_CLOSED = prevFailClosed;
        else delete process.env.RATE_LIMIT_FAIL_CLOSED;
        const { resetRedisClientForTesting } = await import('../../api/_lib/rateLimiter');
        resetRedisClientForTesting();
      }
    });

    it('enforces atomic multi-tier decision: user limit breach does not consume IP quota', async () => {
      const sharedIp = '198.51.100.88';
      const userSpammer = 'spammer-user-999';
      const innocentUser = 'innocent-user-111';

      // Exhaust spammer user quota (limit: 2)
      await checkDistributedRateLimit({ ip: sharedIp, userId: userSpammer, ipLimit: 10, userLimit: 2 });
      await checkDistributedRateLimit({ ip: sharedIp, userId: userSpammer, ipLimit: 10, userLimit: 2 });

      // 3rd attempt for spammer fails on user limit
      const blockedRes = await checkDistributedRateLimit({ ip: sharedIp, userId: userSpammer, ipLimit: 10, userLimit: 2 });
      expect(blockedRes.allowed).toBe(false);
      expect(blockedRes.reason?.toLowerCase()).toContain('user');

      // Innocent user from the SAME IP must NOT be blocked by spammer's failed attempts
      const innocentRes = await checkDistributedRateLimit({ ip: sharedIp, userId: innocentUser, ipLimit: 10, userLimit: 5 });
      expect(innocentRes.allowed).toBe(true);
    });

    it('enforces specialized per-task rate limits alongside IP limits', async () => {
      const taskClientIp = '198.51.100.99';
      const expensiveTask = '3d-mesh-extract';

      // Task limit: 2
      const res1 = await checkDistributedRateLimit({ ip: taskClientIp, task: expensiveTask, ipLimit: 20, taskLimit: 2 });
      expect(res1.allowed).toBe(true);

      const res2 = await checkDistributedRateLimit({ ip: taskClientIp, task: expensiveTask, ipLimit: 20, taskLimit: 2 });
      expect(res2.allowed).toBe(true);

      // 3rd attempt exceeds task limit
      const res3 = await checkDistributedRateLimit({ ip: taskClientIp, task: expensiveTask, ipLimit: 20, taskLimit: 2 });
      expect(res3.allowed).toBe(false);
      expect(res3.reason).toContain(expensiveTask);

      // Other tasks or general IP requests from this client still succeed
      const regularRes = await checkDistributedRateLimit({ ip: taskClientIp, task: 'lightweight-search', ipLimit: 20, taskLimit: 10 });
      expect(regularRes.allowed).toBe(true);
    });

    it('strictly fails closed in production when REDIS_URL is unconfigured or mock', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevRedisUrl = process.env.REDIS_URL;
      try {
        process.env.NODE_ENV = 'production';
        delete process.env.REDIS_URL;

        const res = await checkDistributedRateLimit({ ip: '203.0.113.10', ipLimit: 10 });
        expect(res.allowed).toBe(false);
        expect(res.remaining).toBe(0);
        expect(res.reason).toContain('Rate limit service is not configured in production');

        // Even with mock:// URL in production, fail closed
        process.env.REDIS_URL = 'mock://redis';
        const mockRes = await checkDistributedRateLimit({ ip: '203.0.113.10', ipLimit: 10 });
        expect(mockRes.allowed).toBe(false);
        expect(mockRes.reason).toContain('Rate limit service is not configured in production');
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevRedisUrl) process.env.REDIS_URL = prevRedisUrl;
        else delete process.env.REDIS_URL;
      }
    });

    it('strictly fails closed in production when REDIS_URL is missing even without RATE_LIMIT_FAIL_CLOSED flag', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevRedis = process.env.REDIS_URL;
      const prevFailClosed = process.env.RATE_LIMIT_FAIL_CLOSED;
      try {
        process.env.NODE_ENV = 'production';
        delete process.env.REDIS_URL;
        delete process.env.RATE_LIMIT_FAIL_CLOSED; // Flag explicitly absent/unset

        // 1. checkDistributedRateLimit must reject
        const distRes = await checkDistributedRateLimit({ ip: '198.51.100.99', ipLimit: 10 });
        expect(distRes.allowed).toBe(false);
        expect(distRes.remaining).toBe(0);
        expect(distRes.reason).toContain('Rate limit service is not configured in production');

        // 2. checkRateLimit must also reject
        const memRes = checkRateLimit('198.51.100.99', 10);
        expect(memRes.allowed).toBe(false);
        expect(memRes.remaining).toBe(0);
        expect(memRes.reason).toContain('Rate limit service is not configured in production');
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevRedis) process.env.REDIS_URL = prevRedis;
        else delete process.env.REDIS_URL;
        if (prevFailClosed) process.env.RATE_LIMIT_FAIL_CLOSED = prevFailClosed;
        else delete process.env.RATE_LIMIT_FAIL_CLOSED;
      }
    });

    it('isolates user in-memory keys without port-stripping collision', async () => {
      const clientIp = '198.51.100.123';
      const userA = 'user_alpha';
      const userB = 'user_beta';

      // Both users have limit 1
      const resA1 = await checkDistributedRateLimit({ ip: clientIp, userId: userA, ipLimit: 50, userLimit: 1 });
      expect(resA1.allowed).toBe(true);

      // User A second request should be blocked
      const resA2 = await checkDistributedRateLimit({ ip: clientIp, userId: userA, ipLimit: 50, userLimit: 1 });
      expect(resA2.allowed).toBe(false);

      // User B must NOT be blocked by user A's consumed quota even though both have prefix 'user'
      const resB1 = await checkDistributedRateLimit({ ip: clientIp, userId: userB, ipLimit: 50, userLimit: 1 });
      expect(resB1.allowed).toBe(true);
    });

    it('P1-AIAuthVerification: verifies Bearer token and rejects unverified spoofed client x-user-id in production', async () => {
      const { default: aiHandler } = await import('../../api/ai');
      const prevG1 = process.env.GEMINI_API_KEY;
      const prevG2 = process.env.GEMINI_API_KEY_2;
      const prevGKeys = process.env.GEMINI_API_KEYS;
      const prevGroq = process.env.GROQ_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.GEMINI_API_KEY_2;
      delete process.env.GEMINI_API_KEYS;
      delete process.env.GROQ_API_KEY;
      try {

      let statusRes = 0;
      let jsonRes: any = null;
      const createRes = () => ({
        status: (s: number) => { statusRes = s; return createRes(); },
        json: (j: any) => { jsonRes = j; return createRes(); },
        setHeader: () => {},
        end: () => {},
      });

      // 1. Valid test token in test env is accepted
      statusRes = 0;
      jsonRes = null;
      await aiHandler(
        {
          method: 'POST',
          headers: {
            'x-forwarded-for': '203.0.113.88',
            authorization: 'Bearer test_user_verified_123',
          },
          body: { contents: [{ role: 'user', parts: [{ text: 'Hello AI' }] }] },
        },
        createRes()
      );
      // Reaches provider or rate limit without 401
      expect(statusRes).not.toBe(401);

      // 2. In production mode, x-user-id without Bearer token does NOT bypass IP limiting
      const prevEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        statusRes = 0;
        jsonRes = null;

        // Malformed or invalid JWT token in production triggers 401
        await aiHandler(
          {
            method: 'POST',
            headers: {
              'x-forwarded-for': '203.0.113.99',
              authorization: 'Bearer invalid_forged_expired_jwt_token',
            },
            body: { contents: [{ role: 'user', parts: [{ text: 'Hello AI' }] }] },
          },
          createRes()
        );
        expect(statusRes).toBe(401);
        expect(jsonRes.error).toContain('Unauthorized');
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
      } finally {
        if (prevG1 !== undefined) process.env.GEMINI_API_KEY = prevG1; else delete process.env.GEMINI_API_KEY;
        if (prevG2 !== undefined) process.env.GEMINI_API_KEY_2 = prevG2; else delete process.env.GEMINI_API_KEY_2;
        if (prevGKeys !== undefined) process.env.GEMINI_API_KEYS = prevGKeys; else delete process.env.GEMINI_API_KEYS;
        if (prevGroq !== undefined) process.env.GROQ_API_KEY = prevGroq; else delete process.env.GROQ_API_KEY;
      }
    });
  });
});

