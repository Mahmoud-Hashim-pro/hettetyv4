import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { devMemoryStore } from '../../api/_lib/neon';

vi.mock('@aws-sdk/client-s3', () => {
  class MockS3Client {
    send = vi.fn().mockResolvedValue({});
  }
  class PutObjectCommand {
    input: any;
    constructor(input: any) {
      this.input = input;
    }
  }
  class GetObjectCommand {
    input: any;
    constructor(input: any) {
      this.input = input;
    }
  }
  class DeleteObjectCommand {
    input: any;
    constructor(input: any) {
      this.input = input;
    }
  }
  class HeadBucketCommand {
    input: any;
    constructor(input: any) {
      this.input = input;
    }
  }
  return {
    S3Client: MockS3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand,
    HeadBucketCommand,
  };
});

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async (_client: any, cmd: any) => {
    const key = cmd?.input?.Key || 'unknown';
    return `https://s3.mock.neon.tech/property-files/${encodeURIComponent(key)}?X-Amz-Signature=mock`;
  }),
}));

import storageHandler from '../../api/storage';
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

describe('Tier 2 — Neon Object Storage Security (/api/storage) & Client Delete Resilience', () => {
  const realFetch = globalThis.fetch;
  const envBackup: Record<string, string | undefined> = {};
  const envKeys = [
    'DATABASE_URL',
    'POSTGRES_URL',
    'NEON_DATABASE_URL',
    'AWS_ENDPOINT_URL_S3',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'NEON_STORAGE_BUCKET',
  ];

  beforeEach(() => {
    for (const k of envKeys) {
      envBackup[k] = process.env[k];
    }
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.NEON_DATABASE_URL;
    process.env.AWS_ENDPOINT_URL_S3 = 'https://storage.eu-central-1.neon.tech';
    process.env.AWS_ACCESS_KEY_ID = 'test-access-key';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key';
    process.env.NEON_STORAGE_BUCKET = 'property-files';

    devMemoryStore.properties.clear();
    devMemoryStore.properties.set('prop_owner_A', {
      id: 'prop_owner_A',
      authorUid: 'test_owner_alice',
      listingState: 'Live',
      title: 'Alice Luxury Villa',
    });
    devMemoryStore.properties.set('prop_draft_A', {
      id: 'prop_draft_A',
      authorUid: 'test_owner_alice',
      listingState: 'Draft',
      title: 'Alice Draft Villa',
    });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of envKeys) {
      if (envBackup[k] === undefined) delete process.env[k];
      else process.env[k] = envBackup[k];
    }
    vi.restoreAllMocks();
  });

  it('rejects unauthenticated requests to mutating and presign endpoints with 401', async () => {
    for (const action of ['presign-upload', 'presign-download', 'upload', 'delete']) {
      const res = makeMockRes();
      await storageHandler(
        {
          method: 'POST',
          url: `/api/storage?action=${action}`,
          headers: {},
          body: {
            path: 'user_documents/test_owner_alice/id.pdf',
            contentType: 'application/pdf',
            dataBase64: Buffer.from('%PDF-1.4 ok').toString('base64'),
          },
        },
        res.res
      );
      expect(res.statusCode).toBe(401);
    }
  });

  it('enforces strict prefix & property-ownership authorization across presign-download, upload, file, and delete', async () => {
    // 1. Bob cannot presign-download Alice's legal deed or private user_documents
    const dlLegalRes = makeMockRes();
    await storageHandler(
      {
        method: 'POST',
        url: '/api/storage?action=presign-download',
        headers: { authorization: 'Bearer test_intruder_bob' },
        body: { path: 'properties/prop_owner_A/legal/deed.pdf' },
      },
      dlLegalRes.res
    );
    expect(dlLegalRes.statusCode).toBe(403);

    const dlUserDocRes = makeMockRes();
    await storageHandler(
      {
        method: 'POST',
        url: '/api/storage?action=presign-download',
        headers: { authorization: 'Bearer test_intruder_bob' },
        body: { path: 'user_documents/test_owner_alice/passport.pdf' },
      },
      dlUserDocRes.res
    );
    expect(dlUserDocRes.statusCode).toBe(403);

    // 2. Unauthenticated GET ?action=file is forbidden for properties/*/legal/* and Draft property media
    const fileLegalRes = makeMockRes();
    await storageHandler(
      {
        method: 'GET',
        url: '/api/storage?action=file&path=properties%2Fprop_owner_A%2Flegal%2Fdeed.pdf',
        headers: {},
      },
      fileLegalRes.res
    );
    expect(fileLegalRes.statusCode).toBe(403);

    const fileDraftRes = makeMockRes();
    await storageHandler(
      {
        method: 'GET',
        url: '/api/storage?action=file&path=properties%2Fprop_draft_A%2Fimages%2Fphoto.jpg',
        headers: {},
      },
      fileDraftRes.res
    );
    expect(fileDraftRes.statusCode).toBe(403);

    // 3. Public Live listing gallery photo is allowed via GET ?action=file -> 302
    const fileLiveRes = makeMockRes();
    await storageHandler(
      {
        method: 'GET',
        url: '/api/storage?action=file&path=properties%2Fprop_owner_A%2Fimages%2Fcover.jpg',
        headers: {},
      },
      fileLiveRes.res
    );
    expect(fileLiveRes.statusCode).toBe(302);
    expect(fileLiveRes.headers.location).toContain('property-files');

    // 4. Bob cannot upload to Alice's property or delete Alice's files
    const uploadBobRes = makeMockRes();
    await storageHandler(
      {
        method: 'POST',
        url: '/api/storage?action=upload',
        headers: { authorization: 'Bearer test_intruder_bob' },
        body: {
          path: 'properties/prop_owner_A/images/hijack.jpg',
          contentType: 'image/jpeg',
          dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'),
        },
      },
      uploadBobRes.res
    );
    expect(uploadBobRes.statusCode).toBe(403);

    const deleteBobRes = makeMockRes();
    await storageHandler(
      {
        method: 'POST',
        url: '/api/storage?action=delete',
        headers: { authorization: 'Bearer test_intruder_bob' },
        body: { path: 'properties/prop_owner_A/images/cover.jpg' },
      },
      deleteBobRes.res
    );
    expect(deleteBobRes.statusCode).toBe(403);

    // 5. Alice (owner) can upload, presign-download legal doc, and delete her own asset
    const uploadAliceRes = makeMockRes();
    await storageHandler(
      {
        method: 'POST',
        url: '/api/storage?action=upload',
        headers: { authorization: 'Bearer test_owner_alice' },
        body: {
          path: 'properties/prop_owner_A/legal/deed.pdf',
          contentType: 'application/pdf',
          dataBase64: Buffer.from('%PDF-1.4 deed').toString('base64'),
        },
      },
      uploadAliceRes.res
    );
    expect(uploadAliceRes.statusCode).toBe(200);
    expect(uploadAliceRes.body.success).toBe(true);

    const dlAliceRes = makeMockRes();
    await storageHandler(
      {
        method: 'POST',
        url: '/api/storage?action=presign-download',
        headers: { authorization: 'Bearer test_owner_alice' },
        body: { path: 'properties/prop_owner_A/legal/deed.pdf' },
      },
      dlAliceRes.res
    );
    expect(dlAliceRes.statusCode).toBe(200);
    expect(dlAliceRes.body.url).toContain('property-files');

    const delAliceRes = makeMockRes();
    await storageHandler(
      {
        method: 'POST',
        url: '/api/storage?action=delete',
        headers: { authorization: 'Bearer test_owner_alice' },
        body: { path: 'properties/prop_owner_A/legal/deed.pdf' },
      },
      delAliceRes.res
    );
    expect(delAliceRes.statusCode).toBe(200);
    expect(delAliceRes.body.deleted).toBe(true);
  });

  it('still calls /api/storage?action=delete from NeonClient.deleteFile even when directUploadSupported is null (fresh instance)', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, deleted: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    globalThis.fetch = fetchSpy as any;

    const freshClient = new NeonClient('https://hettety.vercel.app');
    await freshClient.deleteFile('user_documents/uid-1/old_id.pdf');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    expect(String(calledUrl)).toBe('https://hettety.vercel.app/api/storage?action=delete');
    expect(calledInit.method).toBe('POST');
    expect(JSON.parse(calledInit.body as string)).toEqual({
      action: 'delete',
      path: 'user_documents/uid-1/old_id.pdf',
    });
  });
});
