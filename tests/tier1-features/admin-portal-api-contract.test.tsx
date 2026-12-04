import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import adminHandler from '../../api/admin';
import reconstructionHandler from '../../api/reconstruction';
import txHandler from '../../api/transactions';
import { adminPortalService } from '../../src/features/admin/services/adminPortalService';
import {
  devMemoryStore,
  getInMemoryAuditLogs,
} from '../../api/_lib/neon';
import { mockTransactionsStore } from '../../api/transactions';
import { TransactionRecord, UserDocument } from '../../src/types';
import { DEFAULT_SYSTEM_SETTINGS, UserAccountRecord } from '../../src/features/admin/types';
import * as firebase from '../../src/firebase';

const ALL_ENV_DB_KEYS = ['DATABASE_URL', 'POSTGRES_URL', 'NEON_DATABASE_URL'] as const;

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

function resetInMemoryStores() {
  devMemoryStore.users.clear();
  devMemoryStore.properties.clear();
  devMemoryStore.user_documents.clear();
  devMemoryStore.purchases.clear();
  devMemoryStore.reports.clear();
  devMemoryStore.sessions.clear();
  devMemoryStore.notifications.clear();
  mockTransactionsStore.clear();
  devMemoryStore.settings = { ...DEFAULT_SYSTEM_SETTINGS };
}

describe('Tier 1 — Admin Portal Service <-> /api/admin & /api/reconstruction Parity Contract', () => {
  const realFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ALL_ENV_DB_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    delete process.env.AWS_ENDPOINT_URL_S3;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;

    resetInMemoryStores();

    // Seed baseline records in shared in-memory stores used by api/admin.ts
    devMemoryStore.users.set('usr_target_1', {
      id: 'usr_target_1',
      email: 'target1@hettety.com',
      name: 'Target Primary',
      role: 'buyer',
      kyc_status: 'pending',
      is_suspended: false,
      created_at: '2026-06-01T10:00:00.000Z',
    });
    devMemoryStore.users.set('usr_target_2', {
      id: 'usr_target_2',
      email: 'target1@hettety.com',
      name: 'Target Duplicate',
      role: 'buyer',
      kyc_status: 'pending',
      is_suspended: false,
      created_at: '2026-06-02T10:00:00.000Z',
    });

    devMemoryStore.properties.set('prop_admin_1', {
      id: 'prop_admin_1',
      title: 'Katameya Dunes Residence',
      location: 'New Cairo',
      price: 18_500_000,
      area: 410,
      status: 'For Sale',
      availability: 'Available',
      listingState: 'Live',
      authorUid: 'usr_target_1',
    });

    devMemoryStore.user_documents.set('doc_rev_1', {
      id: 'doc_rev_1',
      ownerUid: 'usr_target_1',
      name: 'Contract.pdf',
      reviewStatus: 'Uploaded',
    });

    mockTransactionsStore.set('tx_adm_1', {
      id: 'tx_adm_1',
      propertyId: 'prop_admin_1',
      propertyTitle: 'Katameya Dunes Residence',
      buyerId: 'usr_target_1',
      buyerName: 'Target Primary',
      buyerPhone: '+201001112233',
      sellerId: 'seller-1',
      sellerName: 'Seller',
      agreedPrice: 18_000_000,
      depositAmount: 500_000,
      depositPercent: 5,
      currency: 'EGP',
      status: 'deposit_pending',
      depositStatus: 'payment_pending',
      idempotencyKey: 'idem_adm_1',
      createdAt: '2026-09-01T10:00:00.000Z',
      updatedAt: '2026-09-01T10:00:00.000Z',
    });

    devMemoryStore.reports.set('rep_adm_1', {
      id: 'rep_adm_1',
      propertyId: 'prop_admin_1',
      reporterId: 'usr_target_1',
      reason: 'Price check needed',
      status: 'open',
    });

    // Bridge client AdminPortalService fetch calls directly into our real /api/admin & /api/reconstruction handlers
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const parsedUrl = new URL(urlStr, 'https://hettety.vercel.app');
      const query: Record<string, string> = {};
      parsedUrl.searchParams.forEach((v, k) => {
        query[k] = v;
      });
      const bodyObj = init?.body ? JSON.parse(String(init.body)) : {};
      const mockRes = makeMockRes();
      const req = {
        method: (init?.method || 'GET').toUpperCase(),
        url: `${parsedUrl.pathname}${parsedUrl.search}`,
        query,
        headers: {
          authorization: 'Bearer test_super_admin-test-token',
          ...(init?.headers as Record<string, string>),
        },
        body: bodyObj,
      };

      if (parsedUrl.pathname === '/api/admin') {
        await adminHandler(req, mockRes.res);
      } else if (parsedUrl.pathname === '/api/reconstruction') {
        await reconstructionHandler(req, mockRes.res);
      } else if (parsedUrl.pathname === '/api/transactions') {
        await txHandler(req, mockRes.res);
      }

      return new Response(JSON.stringify(mockRes.body ?? {}), {
        status: mockRes.statusCode,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of ALL_ENV_DB_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    vi.restoreAllMocks();
  });

  it('wires all admin mutations (listing state, availability, document review, KYC, suspend/delete with accountIds, transaction, report, audit-log, and reset) end-to-end against api/admin.ts', async () => {
    vi.spyOn(firebase, 'addDoc').mockResolvedValue({ id: 'fb_aud' } as any);

    // 1. Default storage provider is neon_storage and snapshot exposes object_storage health
    expect(DEFAULT_SYSTEM_SETTINGS.storageProvider).toBe('neon_storage');
    const snapRes = makeMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: '/api/admin?action=snapshot',
        query: { action: 'snapshot' },
        headers: { authorization: 'Bearer test_super_admin-test-token' },
      },
      snapRes.res
    );
    expect(snapRes.statusCode).toBe(200);
    const objStorageItem = snapRes.body.metrics.servicesHealth.find(
      (s: any) => s.id === 'object_storage'
    );
    expect(objStorageItem).toBeDefined();
    expect(objStorageItem.provider).toMatch(/Neon Object Storage/i);

    // 2. set-listing-state & set-availability
    await adminPortalService.setPropertyListingState('prop_admin_1', 'Draft', 'admin@hettety.com');
    expect(devMemoryStore.properties.get('prop_admin_1')?.listingState).toBe('Draft');

    await adminPortalService.setPropertyAvailability('prop_admin_1', 'Reserved', 'admin@hettety.com');
    expect(devMemoryStore.properties.get('prop_admin_1')?.availability).toBe('Reserved');

    // 3. review-document
    const docRecord: UserDocument = {
      id: 'doc_rev_1',
      ownerUid: 'usr_target_1',
      name: 'Contract.pdf',
      type: 'application/pdf',
      size: 2048,
      uploadDate: '2026-09-01',
      content: 'https://cdn.hettety.com/Contract.pdf',
      reviewStatus: 'Uploaded',
    };
    await adminPortalService.reviewDocument(docRecord, 'Checked', 'Signature confirmed', 'admin@hettety.com');
    expect(devMemoryStore.user_documents.get('doc_rev_1')?.reviewStatus).toBe('Checked');

    // 4. update-kyc & suspend-user across duplicate accountIds
    const mergedUser: UserAccountRecord = {
      id: 'usr_target_1',
      uid: 'usr_target_1',
      email: 'target1@hettety.com',
      name: 'Target Primary',
      role: 'buyer',
      kycStatus: 'pending',
      isSuspended: false,
      createdAt: '2026-06-01T10:00:00.000Z',
      lastLoginAt: '2026-06-02T10:00:00.000Z',
      accounts: 2,
      accountIds: ['usr_target_1', 'usr_target_2'],
    };

    await adminPortalService.updateUserKyc(mergedUser, 'verified', 'admin@hettety.com');
    expect(devMemoryStore.users.get('usr_target_1')?.kyc_status).toBe('verified');
    expect(devMemoryStore.users.get('usr_target_2')?.kyc_status).toBe('verified');

    await adminPortalService.setUserSuspended(mergedUser, true, 'admin@hettety.com');
    expect(devMemoryStore.users.get('usr_target_1')?.is_suspended).toBe(true);
    expect(devMemoryStore.users.get('usr_target_2')?.is_suspended).toBe(true);

    // 5. update-transaction (hits /api/admin update-transaction directly)
    const txRecord = mockTransactionsStore.get('tx_adm_1') as TransactionRecord;
    await adminPortalService.updateTransactionStatus(
      txRecord,
      'contract_drafting',
      'held_in_escrow',
      'ESC-9921',
      'admin@hettety.com'
    );
    expect(mockTransactionsStore.get('tx_adm_1')?.status).toBe('contract_drafting');
    expect(mockTransactionsStore.get('tx_adm_1')?.escrowReference).toBe('ESC-9921');

    // 6. resolve-report
    await adminPortalService.resolveReport('rep_adm_1', 'admin@hettety.com');
    expect(devMemoryStore.reports.get('rep_adm_1')?.status).toBe('resolved');

    // 7. delete-user with accountIds removes both linked records
    await adminPortalService.deleteUserAccount(mergedUser, 'admin@hettety.com');
    expect(devMemoryStore.users.has('usr_target_1')).toBe(false);
    expect(devMemoryStore.users.has('usr_target_2')).toBe(false);

    // 8. audit-log entries recorded remotely
    expect(getInMemoryAuditLogs().length).toBeGreaterThanOrEqual(7);

    // 9. reset-properties-keep-users deletes all properties & preserves remaining users
    devMemoryStore.users.set('usr_preserved', {
      id: 'usr_preserved',
      email: 'preserved@hettety.com',
      name: 'Preserved User',
      role: 'seller',
      kyc_status: 'verified',
      is_suspended: false,
    });
    const resetResult = await adminPortalService.resetPropertiesKeepUsers('abdallahahmedpilot2426@gmail.com');
    expect(resetResult.success).toBe(true);
    expect(resetResult.deletedProperties).toBe(1);
    expect(devMemoryStore.properties.size).toBe(0);
    expect(devMemoryStore.users.has('usr_preserved')).toBe(true);

    // 10. fetchReconstructionMetrics hits /api/reconstruction?action=metrics
    const recMetrics = await adminPortalService.fetchReconstructionMetrics();
    expect(recMetrics.online).toBe(true);
    expect(recMetrics.metrics).toHaveProperty('totalJobs');
  });
});
