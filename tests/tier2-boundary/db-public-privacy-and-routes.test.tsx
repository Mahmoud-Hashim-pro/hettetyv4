import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import dbHandler from '../../api/db';
import { signAuthToken, hashToken } from '../../api/_lib/auth';
import { devMemoryStore } from '../../api/_lib/neon';
import App from '../../src/App';
import * as firebase from '../../src/firebase';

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

function createSignedUser(uid: string, email: string, role: 'buyer' | 'seller' | 'admin') {
  const sid = `sess_${uid}`;
  devMemoryStore.users.set(uid, {
    id: uid,
    email,
    name: `${role} user`,
    role,
    kyc_status: 'verified',
    is_suspended: false,
  });
  const jwt = signAuthToken({ uid, email, role, sid }, 3600);
  devMemoryStore.sessions.set(sid, {
    id: sid,
    userId: uid,
    tokenHash: hashToken(jwt),
    expiresAt: Date.now() + 3_600_000,
    revokedAt: null,
  });
  return `Bearer ${jwt}`;
}

describe('Tier 2 — Public DB Privacy Redaction & URL Route Tampering Guards', () => {
  const envKeys = ['DATABASE_URL', 'POSTGRES_URL', 'NEON_DATABASE_URL'] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    devMemoryStore.users.clear();
    devMemoryStore.sessions.clear();
    devMemoryStore.properties.clear();
    devMemoryStore.reviews.clear();

    devMemoryStore.properties.set('prop_live', {
      id: 'prop_live',
      title: 'Live Hyde Park Townhouse',
      location: 'New Cairo',
      price: 15_000_000,
      area: 210,
      listingState: 'Live',
      verificationStatus: 'Verified',
      verifiedBy: 'secret-admin@hettety.com',
      legalDocs: [{ name: 'deed.pdf', url: '/api/storage?key=legal/deed.pdf' }],
      reviewNote: 'Internal check passed',
      authorUid: 'owner_alice',
    });
    devMemoryStore.properties.set('prop_draft', {
      id: 'prop_draft',
      title: 'Secret Draft Villa',
      location: 'West Cairo',
      price: 30_000_000,
      area: 400,
      listingState: 'Draft',
      verificationStatus: 'Pending',
      authorUid: 'owner_alice',
    });
    devMemoryStore.properties.set('prop_rejected', {
      id: 'prop_rejected',
      title: 'Rejected Listing',
      location: 'Maadi',
      price: 4_000_000,
      area: 120,
      listingState: 'Live',
      verificationStatus: 'Rejected',
      rejectedAt: '2026-12-01T00:00:00Z',
      reviewNote: 'Forged document',
      authorUid: 'owner_alice',
    });
    devMemoryStore.properties.set('prop_removed', {
      id: 'prop_removed',
      title: 'Removed Listing',
      location: 'Zamalek',
      price: 8_000_000,
      area: 160,
      listingState: 'Removed',
      verificationStatus: 'Pending',
      authorUid: 'owner_alice',
    });

    devMemoryStore.reviews.set('rev_1', {
      id: 'rev_1',
      propertyId: 'prop_live',
      userId: 'reviewer_1',
      userName: 'Salma',
      email: 'salma@private.test',
      userEmail: 'salma@private.test',
      rating: 5,
      comment: 'Great compound!',
    });
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    window.history.replaceState(null, '', '/');
    (firebase.auth as any).currentUser = null;
    vi.clearAllMocks();
  });

  describe('1. api/db.ts property & review privacy redaction', () => {
    it('hides Draft, Rejected, and Removed properties and strips private fields for anonymous and non-owner callers', async () => {
      const buyerAuth = createSignedUser('buyer_bob', 'bob@test.local', 'buyer');

      for (const headers of [{}, { authorization: buyerAuth }]) {
        const listRes = makeMockRes();
        await dbHandler(
          { method: 'GET', url: '/api/db?table=properties', query: { table: 'properties' }, headers },
          listRes.res
        );
        expect(listRes.statusCode).toBe(200);
        expect(listRes.body.items.map((p: any) => p.id)).toEqual(['prop_live']);

        const item = listRes.body.items[0];
        expect(item.verifiedBy).toBeUndefined();
        expect(item.legalDocs).toBeUndefined();
        expect(item.reviewNote).toBeUndefined();
        expect(item.rejectedAt).toBeUndefined();
        expect(item.authorUid).toBeUndefined();

        // Direct GET on Draft/Rejected/Removed returns 404
        for (const hiddenId of ['prop_draft', 'prop_rejected', 'prop_removed']) {
          const getRes = makeMockRes();
          await dbHandler(
            {
              method: 'GET',
              url: `/api/db?table=properties&id=${hiddenId}`,
              query: { table: 'properties', id: hiddenId },
              headers,
            },
            getRes.res
          );
          expect(getRes.statusCode).toBe(404);
        }

        // Direct GET on live property also strips private fields
        const liveRes = makeMockRes();
        await dbHandler(
          {
            method: 'GET',
            url: '/api/db?table=properties&id=prop_live',
            query: { table: 'properties', id: 'prop_live' },
            headers,
          },
          liveRes.res
        );
        expect(liveRes.statusCode).toBe(200);
        expect(liveRes.body.item.verifiedBy).toBeUndefined();
        expect(liveRes.body.item.legalDocs).toBeUndefined();
        expect(liveRes.body.item.authorUid).toBeUndefined();

        // Probing another user's authorUid returns empty array
        const probeRes = makeMockRes();
        await dbHandler(
          {
            method: 'GET',
            url: '/api/db?table=properties&authorUid=owner_alice',
            query: { table: 'properties', authorUid: 'owner_alice' },
            headers,
          },
          probeRes.res
        );
        expect(probeRes.statusCode).toBe(200);
        expect(probeRes.body.items).toEqual([]);
      }
    });

    it('returns full records including Draft/Rejected and private fields to the owner and admins', async () => {
      const ownerAuth = createSignedUser('owner_alice', 'alice@test.local', 'seller');
      const adminAuth = createSignedUser('admin_root', 'admin@test.local', 'admin');

      for (const headers of [{ authorization: ownerAuth }, { authorization: adminAuth }]) {
        const listRes = makeMockRes();
        await dbHandler(
          { method: 'GET', url: '/api/db?table=properties', query: { table: 'properties' }, headers },
          listRes.res
        );
        expect(listRes.statusCode).toBe(200);
        expect(listRes.body.items).toHaveLength(4);
        const live = listRes.body.items.find((p: any) => p.id === 'prop_live');
        expect(live.verifiedBy).toBe('secret-admin@hettety.com');
        expect(live.legalDocs).toHaveLength(1);
        expect(live.authorUid).toBe('owner_alice');
      }

      // Owner can filter by their own authorUid
      const ownRes = makeMockRes();
      await dbHandler(
        {
          method: 'GET',
          url: '/api/db?table=properties&authorUid=owner_alice',
          query: { table: 'properties', authorUid: 'owner_alice' },
          headers: { authorization: ownerAuth },
        },
        ownRes.res
      );
      expect(ownRes.statusCode).toBe(200);
      expect(ownRes.body.items).toHaveLength(4);
    });

    it('strips email/userEmail from reviews for anonymous/non-owner viewers and keeps them for owner/admin', async () => {
      const anonRes = makeMockRes();
      await dbHandler(
        { method: 'GET', url: '/api/db?table=reviews', query: { table: 'reviews' }, headers: {} },
        anonRes.res
      );
      expect(anonRes.statusCode).toBe(200);
      expect(anonRes.body.items[0].email).toBeUndefined();
      expect(anonRes.body.items[0].userEmail).toBeUndefined();
      expect(anonRes.body.items[0].comment).toBe('Great compound!');

      const reviewerAuth = createSignedUser('reviewer_1', 'salma@private.test', 'buyer');
      const ownerRes = makeMockRes();
      await dbHandler(
        {
          method: 'GET',
          url: '/api/db?table=reviews',
          query: { table: 'reviews' },
          headers: { authorization: reviewerAuth },
        },
        ownerRes.res
      );
      expect(ownerRes.body.items[0].email).toBe('salma@private.test');
    });

    it('rejects unauthenticated access to every private/admin table with 401', async () => {
      const privateTables = [
        'users',
        'chat_sessions',
        'user_documents',
        'purchases',
        'notifications',
        'crm_leads',
        'contact_messages',
        'reports',
        'alert_subscriptions',
      ];
      for (const table of privateTables) {
        const res = makeMockRes();
        await dbHandler(
          { method: 'GET', url: `/api/db?table=${table}`, query: { table }, headers: {} },
          res.res
        );
        expect(res.statusCode).toBe(401);
      }
    });
  });

  describe('2. App.tsx URL route tampering guards', () => {
    const setupAppMocks = (user: { uid: string; email: string; displayName?: string } | null) => {
      localStorage.clear();
      localStorage.setItem('hettety_consent', JSON.stringify({ necessary: true }));
      (firebase.auth as any).currentUser = user;
      vi.spyOn(firebase, 'onAuthStateChanged').mockImplementation(((_a: any, cb: any) => {
        cb(user);
        return vi.fn();
      }) as any);
      vi.spyOn(firebase, 'getDocs').mockResolvedValue({ docs: [] } as any);
      vi.spyOn(firebase, 'getDoc').mockResolvedValue({
        exists: () => Boolean(user),
        data: () => (user ? { role: 'buyer', name: user.displayName || 'Buyer' } : {}),
      } as any);
    };

    it.each(['/admin', '/admin/', '/#admin', '/#manage-users'])(
      'redirects signed-out visitor on %s cleanly back to / without rendering admin UI',
      async (url) => {
        setupAppMocks(null);
        window.history.replaceState(null, '', url);
        render(<App />);

        await waitFor(() => {
          expect(window.location.pathname).toBe('/');
          expect(window.location.hash).toBe('');
        });
        expect(screen.queryByText(/HETTETY Admin OS/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/Neon Postgres/i)).not.toBeInTheDocument();
      }
    );

    it('redirects signed-in non-admin visitor on /admin and #manage-users back to /', async () => {
      setupAppMocks({ uid: 'buyer_1', email: 'buyer@example.test', displayName: 'Buyer' });
      window.history.replaceState(null, '', '/#manage-users');
      render(<App />);

      await waitFor(() => {
        expect(window.location.pathname).toBe('/');
        expect(window.location.hash).toBe('');
      });
      expect(screen.queryByText(/HETTETY Admin OS/i)).not.toBeInTheDocument();
    });

    it('redirects empty /#payment checkout route cleanly to /#listings', async () => {
      setupAppMocks(null);
      window.history.replaceState(null, '', '/#payment');
      render(<App />);

      await waitFor(() => {
        expect(window.location.pathname).toBe('/');
        expect(window.location.hash).toBe('#listings');
      });
    });
  });
});
