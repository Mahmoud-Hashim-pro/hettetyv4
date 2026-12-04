import crypto from 'crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import dbHandler from '../../api/db';
import txHandler, { mockTransactionsStore } from '../../api/transactions';
import reconstructionHandler from '../../api/reconstruction';
import aiHandler from '../../api/ai';
import { signAuthToken, hashToken } from '../../api/_lib/auth';
import { devMemoryStore } from '../../api/_lib/neon';
import { mockPropertiesStore } from '../../api/_lib/reconstructionAuth';
import * as neonStorage from '../../api/_lib/storage';
import { NeonClient } from '../../src/infrastructure/neon/NeonClient';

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
        send(payload: any) {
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

describe('Tier 2 — DB IDOR/Validation, Webhook HMAC, Reconstruction Auth, AI JSON & Live-Origin Mutation Guard', () => {
  const realFetch = globalThis.fetch;
  const envKeys = [
    'DATABASE_URL',
    'POSTGRES_URL',
    'NEON_DATABASE_URL',
    'ESCROW_WEBHOOK_SECRET',
    'PAYMENT_WEBHOOK_SECRET',
    'AWS_ENDPOINT_URL_S3',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'GEMINI_API_KEY',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
    }
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.NEON_DATABASE_URL;

    devMemoryStore.users.clear();
    devMemoryStore.properties.clear();
    mockPropertiesStore.clear();
    devMemoryStore.sessions.clear();
    devMemoryStore.notifications.clear();
    mockTransactionsStore.clear();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    vi.restoreAllMocks();
  });

  it('prevents property overwrite IDOR (409 Conflict), resets verification on non-admin edits, and filters before LIMIT', async () => {
    devMemoryStore.properties.set('prop_existing_1', {
      id: 'prop_existing_1',
      title: 'Original Verified Penthouse',
      location: 'Zamalek',
      price: 25_000_000,
      area: 360,
      status: 'For Sale',
      availability: 'Available',
      listingState: 'Live',
      authorUid: 'test_owner_alice',
      isVerified: true,
      verificationStatus: 'Verified',
      verifiedBy: 'admin@hettety.com',
    });

    // 1. Non-owner trying to create with existing property id -> 409 CONFLICT
    const hijackCreateRes = makeMockRes();
    await dbHandler(
      {
        method: 'POST',
        url: '/api/db',
        headers: { authorization: 'Bearer test_intruder_bob' },
        body: {
          action: 'create',
          table: 'properties',
          data: {
            id: 'prop_existing_1',
            title: 'Hijacked Penthouse',
            location: 'Zamalek',
            price: 100,
            area: 360,
            verificationStatus: 'Verified',
            isVerified: true,
          },
        },
      },
      hijackCreateRes.res
    );
    expect(hijackCreateRes.statusCode).toBe(409);
    expect(hijackCreateRes.body.error).toContain('CONFLICT');
    expect(devMemoryStore.properties.get('prop_existing_1')?.authorUid).toBe('test_owner_alice');

    // 2. Non-admin owner creating a brand-new property cannot self-mint Verified status
    const selfMintCreateRes = makeMockRes();
    await dbHandler(
      {
        method: 'POST',
        url: '/api/db',
        headers: { authorization: 'Bearer test_owner_alice' },
        body: {
          action: 'create',
          table: 'properties',
          data: {
            id: 'prop_new_alice',
            title: 'Fresh Unit',
            location: 'New Cairo',
            price: 6_000_000,
            area: 180,
            isVerified: true,
            verificationStatus: 'Verified',
          },
        },
      },
      selfMintCreateRes.res
    );
    expect(selfMintCreateRes.statusCode).toBe(201);
    expect(selfMintCreateRes.body.data.isVerified).toBe(false);
    expect(selfMintCreateRes.body.data.verificationStatus).toBe('Pending');

    // 3. Non-admin material update resets verified status back to Pending
    const updateRes = makeMockRes();
    await dbHandler(
      {
        method: 'POST',
        url: '/api/db',
        headers: { authorization: 'Bearer test_owner_alice' },
        body: {
          action: 'update',
          table: 'properties',
          id: 'prop_existing_1',
          patch: {
            price: 30_000_000,
            verificationStatus: 'Verified', // Attempted bypass
          },
        },
      },
      updateRes.res
    );
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.body.data.price).toBe(30_000_000);
    expect(updateRes.body.data.isVerified).toBe(false);
    expect(updateRes.body.data.verificationStatus).toBe('Pending');
    expect(updateRes.body.data.verifiedBy).toBeUndefined();

    // 4. Filtering runs before LIMIT and hides Removed listings from non-owners
    devMemoryStore.properties.set('prop_sale_1', {
      id: 'prop_sale_1',
      title: 'Sale 1',
      location: 'Maadi',
      status: 'For Sale',
      listingState: 'Live',
      price: 5_000_000,
      area: 150,
    });
    devMemoryStore.properties.set('prop_rent_1', {
      id: 'prop_rent_1',
      title: 'Rent 1',
      location: 'Maadi',
      status: 'For Rent',
      listingState: 'Live',
      price: 35_000,
      area: 140,
    });
    devMemoryStore.properties.set('prop_rent_2', {
      id: 'prop_rent_2',
      title: 'Rent 2',
      location: 'Dokki',
      status: 'For Rent',
      listingState: 'Live',
      price: 45_000,
      area: 175,
    });
    devMemoryStore.properties.set('prop_removed_secret', {
      id: 'prop_removed_secret',
      title: 'Removed Unit',
      location: 'Maadi',
      status: 'For Rent',
      listingState: 'Removed',
      authorUid: 'someone-else',
      price: 10_000,
      area: 90,
    });

    const filteredListRes = makeMockRes();
    await dbHandler(
      {
        method: 'GET',
        url: '/api/db?table=properties&status=For+Rent&limit=2',
        headers: {},
      },
      filteredListRes.res
    );
    expect(filteredListRes.statusCode).toBe(200);
    expect(filteredListRes.body.items).toHaveLength(2);
    expect(filteredListRes.body.items.every((p: any) => p.status === 'For Rent')).toBe(true);
    expect(
      filteredListRes.body.items.some((p: any) => p.id === 'prop_removed_secret')
    ).toBe(false);
  });

  it('does not let fallback cooldown drop or fake-succeed writes on live deployed origins', async () => {
    let dbWriteCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/db') && (!init?.method || init.method === 'GET')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url.includes('/api/db')) {
        dbWriteCalls++;
        return new Response('Gateway Timeout', { status: 504 });
      }
      return new Response('{}', { status: 404 });
    }) as any;

    const client = new NeonClient('https://hettety.vercel.app');
    // 1. Trigger fallback cooldown via a read
    await client.queryCollection('properties');
    expect((client as any).isInFallbackCooldown()).toBe(true);

    // 2. On a live deployed origin, mutation MUST bypass cooldown, hit /api/db, and reject (never fake local success)
    vi.spyOn(client as any, 'isLiveDeployedOrigin').mockReturnValue(true);
    await expect(
      client.setDocument('properties', 'prop_live_check', {
        title: 'Live Test Villa',
        location: 'New Cairo',
        price: 12_000_000,
        area: 300,
      })
    ).rejects.toThrow(/504|unavailable|Failed/i);
    expect(dbWriteCalls).toBe(1);
  });

  it('settles confirm-escrow via Bearer-less signed HMAC webhook and rejects invalid signatures', async () => {
    process.env.ESCROW_WEBHOOK_SECRET = 'whsec_test_escrow_secret_123';

    mockTransactionsStore.set('tx_webhook_1', {
      id: 'tx_webhook_1',
      propertyId: 'prop_wh_1',
      propertyTitle: 'Somabay Chalet',
      buyerId: 'buyer-1',
      buyerName: 'Buyer',
      buyerPhone: '+201009998877',
      sellerId: 'seller-1',
      sellerName: 'Seller',
      agreedPrice: 9_800_000,
      depositAmount: 250_000,
      depositPercent: 5,
      currency: 'EGP',
      status: 'deposit_pending',
      depositStatus: 'payment_pending',
      idempotencyKey: 'idem_wh_1',
      createdAt: '2026-10-01T10:00:00.000Z',
      updatedAt: '2026-10-01T10:00:00.000Z',
    });

    const webhookPayload = {
      action: 'confirm-escrow',
      transactionId: 'tx_webhook_1',
      verifiedEscrowReference: 'NBE-ESC-2026-77',
      amount: 250_000,
      currency: 'EGP',
      settlementStatus: 'SETTLED',
    };
    const rawBody = JSON.stringify(webhookPayload);
    const validSig = crypto
      .createHmac('sha256', process.env.ESCROW_WEBHOOK_SECRET)
      .update(rawBody)
      .digest('hex');

    // Invalid signature without Bearer header -> fails closed (401/403)
    const badRes = makeMockRes();
    await txHandler(
      {
        method: 'POST',
        url: '/api/transactions?action=confirm-escrow',
        headers: { 'x-webhook-signature': '0'.repeat(validSig.length) },
        body: rawBody,
      },
      badRes.res
    );
    expect([401, 403]).toContain(badRes.statusCode);

    // Invalid signature WITH non-admin Bearer token -> 403 Forbidden
    const badNonAdminRes = makeMockRes();
    await txHandler(
      {
        method: 'POST',
        url: '/api/transactions?action=confirm-escrow',
        headers: {
          authorization: 'Bearer test_regular_buyer',
          'x-webhook-signature': '0'.repeat(validSig.length),
        },
        body: rawBody,
      },
      badNonAdminRes.res
    );
    expect(badNonAdminRes.statusCode).toBe(403);

    // Valid signature WITHOUT Authorization Bearer header -> 200
    const okRes = makeMockRes();
    await txHandler(
      {
        method: 'POST',
        url: '/api/transactions?action=confirm-escrow',
        headers: { 'x-webhook-signature': validSig },
        body: rawBody,
      },
      okRes.res
    );
    expect(okRes.statusCode).toBe(200);
    expect(mockTransactionsStore.get('tx_webhook_1')?.status).toBe('deposit_escrowed');
    expect(mockTransactionsStore.get('tx_webhook_1')?.escrowReference).toBe('NBE-ESC-2026-77');
  });

  it('handles OPTIONS 204 and Neon JWT authentication in api/reconstruction.ts', async () => {
    const optRes = makeMockRes();
    await reconstructionHandler({ method: 'OPTIONS', headers: {} }, optRes.res);
    expect(optRes.statusCode).toBe(204);

    const uid = 'usr_rec_neon_1';
    const sid = 'sess_rec_neon_1';
    const email = 'creator@hettety.com';
    devMemoryStore.users.set(uid, {
      id: uid,
      email,
      name: '3D Creator',
      role: 'seller',
      kyc_status: 'verified',
      is_suspended: false,
    });
    const jwt = signAuthToken({ uid, email, role: 'seller', sid }, 3600);
    devMemoryStore.sessions.set(sid, {
      id: sid,
      userId: uid,
      tokenHash: hashToken(jwt),
      expiresAt: Date.now() + 3600_000,
      revokedAt: null,
    });

    mockPropertiesStore.set('prop_rec_neon_1', { authorUid: uid });
    const createRes = makeMockRes();
    await reconstructionHandler(
      {
        method: 'POST',
        url: '/api/reconstruction?action=create-job',
        query: { action: 'create-job' },
        headers: { authorization: `Bearer ${jwt}` },
        body: {
          action: 'create-job',
          propertyId: 'prop_rec_neon_1',
          preset: 'balanced',
          files: [
            {
              name: 'frame_01.jpg',
              sizeBytes: 1024,
              mimeType: 'image/jpeg',
              sha256: 'a'.repeat(64),
            },
          ],
        },
      },
      createRes.res
    );
    expect(createRes.statusCode).toBe(200);
    expect(createRes.body.job.ownerId).toBe(uid);
  });

  it('rejects malformed JSON body with 400 and resolves Neon /api/storage fileUrl parts in api/ai.ts', async () => {
    // 1. Malformed raw JSON string -> 400
    const badJsonRes = makeMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai',
        headers: { 'x-user-id': 'test_ai_user' },
        body: '{invalid_json:',
      },
      badJsonRes.res
    );
    expect(badJsonRes.statusCode).toBe(400);
    expect(badJsonRes.body.error).toMatch(/Malformed JSON|Invalid JSON/i);

    // 2. Valid AI request attaching Neon /api/storage?action=file&path=... image
    process.env.AWS_ENDPOINT_URL_S3 = 'https://storage.eu-central-1.neon.tech';
    process.env.AWS_ACCESS_KEY_ID = 'test-key';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
    process.env.GEMINI_API_KEY = 'AIzaTestKeyForUnitMockingOnly';

    const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    vi.spyOn(neonStorage, 'getNeonObjectForFetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h.toLowerCase() === 'content-length' ? String(jpegBytes.byteLength) : null) },
      arrayBuffer: async () => jpegBytes.buffer.slice(0),
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: 'Floor plan reviewed clearly.' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as any;

    const aiRes = makeMockRes();
    await aiHandler(
      {
        method: 'POST',
        url: '/api/ai',
        headers: { authorization: 'Bearer test_ai_user_1' },
        body: {
          task: 'chat',
          contents: [
            {
              role: 'user',
              parts: [
                { text: 'Check this floor plan' },
                {
                  fileUrl: {
                    url: '/api/storage?action=file&path=properties%2Fprop_demo%2Fimages%2Ffloorplan.jpg',
                    mimeType: 'image/jpeg',
                  },
                },
              ],
            },
          ],
        },
      },
      aiRes.res
    );
    expect(aiRes.statusCode).toBe(200);
    expect(aiRes.body.text).toContain('Floor plan reviewed clearly.');
    expect(neonStorage.getNeonObjectForFetch).toHaveBeenCalledWith('properties/prop_demo/images/floorplan.jpg');
  });
});
