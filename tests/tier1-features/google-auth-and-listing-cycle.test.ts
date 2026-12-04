import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  getGoogleClientId,
  getGoogleClientSecret,
  isGoogleOAuthConfigured,
  signOAuthState,
  verifyOAuthState,
} from '../../api/_lib/auth';
import {
  createPresignedUploadUrl,
  getNeonStorageBucket,
  getNeonStorageEndpoint,
  isNeonStorageConfigured,
} from '../../api/_lib/storage';
import { NeonClient } from '../../src/infrastructure/neon/NeonClient';
import { storagePathFromUrl } from '../../src/shared/utils/propertyFormatters';
import {
  FilterPropertiesUseCase,
  DEFAULT_PROPERTY_FILTER_CRITERIA,
} from '../../src/core/use-cases/FilterPropertiesUseCase';
import { AuthForm } from '../../src/features/auth/AuthForm';
import { TRANSLATIONS } from '../../src/constants';
import { Property } from '../../src/types';

describe('Tier 1 — Google OAuth & Property Listing Persistence Cycle', () => {
  const realFetch = globalThis.fetch;
  const origClientId = process.env.GOOGLE_CLIENT_ID;
  const origClientSecret = process.env.GOOGLE_CLIENT_SECRET;

  beforeEach(() => {
    localStorage.clear();
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (origClientId !== undefined) process.env.GOOGLE_CLIENT_ID = origClientId;
    else delete process.env.GOOGLE_CLIENT_ID;
    if (origClientSecret !== undefined) process.env.GOOGLE_CLIENT_SECRET = origClientSecret;
    else delete process.env.GOOGLE_CLIENT_SECRET;
  });

  it('detects Google OAuth configuration accurately and validates signed OAuth state tokens', () => {
    expect(isGoogleOAuthConfigured()).toBe(false);
    expect(getGoogleClientId()).toBe('');
    expect(getGoogleClientSecret()).toBe('');

    process.env.GOOGLE_CLIENT_ID = '123456-test.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'GOCSPX-test-secret';
    expect(isGoogleOAuthConfigured()).toBe(true);

    const state = signOAuthState({ mode: 'register', origin: 'https://hettety.vercel.app' });
    const verified = verifyOAuthState(state);
    expect(verified).toMatchObject({ mode: 'register', origin: 'https://hettety.vercel.app' });

    // Tampered state token must fail closed
    const tampered = `${state.slice(0, -2)}xx`;
    expect(verifyOAuthState(tampered)).toBeNull();

    // Expired state token must fail closed
    const expired = signOAuthState({ mode: 'login', origin: 'https://hettety.vercel.app' }, -10);
    expect(verifyOAuthState(expired)).toBeNull();
  });

  it('NeonClient throws storage/not-configured instead of fabricating ephemeral blob: URLs when strict mode is enabled', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ success: false, configured: false, error: 'NEON_STORAGE_NOT_CONFIGURED' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    ) as any;

    const client = new NeonClient('https://hettety.vercel.app');
    const tinyJpg = new File(['jpg-bytes'], 'photo.jpg', { type: 'image/jpeg' });

    await expect(
      client.uploadFile('properties/prop-1/photo.jpg', tinyJpg, {
        contentType: 'image/jpeg',
        allowLocalFallback: false,
      })
    ).rejects.toMatchObject({ code: 'storage/not-configured' });
  });

  it('NeonClient falls back to server-proxied /api/storage?action=upload when browser S3 PUT hits CORS', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method || 'GET'} ${url}`);

      if (url.includes('/api/storage?action=presign-upload')) {
        return new Response(
          JSON.stringify({
            success: true,
            configured: true,
            uploadUrl: 'https://storage.neon.example/bucket/properties/prop-1/cover.jpg?X-Amz-Signature=abc',
            downloadUrl: 'https://hettety.vercel.app/api/storage?action=file&path=properties%2Fprop-1%2Fcover.jpg',
            path: 'properties/prop-1/cover.jpg',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.startsWith('https://storage.neon.example/')) {
        throw new TypeError('Failed to fetch (CORS preflight blocked)');
      }

      if (url.includes('/api/storage?action=upload')) {
        return new Response(
          JSON.stringify({
            success: true,
            path: 'properties/prop-1/cover.jpg',
            downloadUrl: 'https://hettety.vercel.app/api/storage?action=file&path=properties%2Fprop-1%2Fcover.jpg',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ success: false }), { status: 404 });
    }) as any;

    const client = new NeonClient('https://hettety.vercel.app');
    const coverFile = new File(['cover-bytes'], 'cover.jpg', { type: 'image/jpeg' });
    const uploaded = await client.uploadFile('properties/prop-1/cover.jpg', coverFile, {
      contentType: 'image/jpeg',
      allowLocalFallback: false,
    });

    expect(uploaded.url).toContain('/api/storage?action=file&path=properties%2Fprop-1%2Fcover.jpg');
    expect(uploaded.url).not.toMatch(/^blob:/);
    expect(calls.some((c) => c.includes('/api/storage?action=upload'))).toBe(true);
  });

  it('extracts storage path cleanly from permanent /api/storage file URLs and legacy storage URLs', () => {
    const permUrl = 'https://hettety.vercel.app/api/storage?action=file&path=properties%2Fprop-42%2Fmedia%2F1.jpg';
    expect(storagePathFromUrl(permUrl)).toBe('properties/prop-42/media/1.jpg');

    const legacyUrl = 'https://firebasestorage.googleapis.com/v0/b/hettety-bucket/o/properties%2Fprop-42%2Fdeed.pdf?alt=media';
    expect(storagePathFromUrl(legacyUrl)).toBe('properties/prop-42/deed.pdf');
  });

  it('shows published regular-user properties (Pending + Live) to regular and unauthenticated visitors', () => {
    const userSubmittedProp: Property = {
      id: 'prop-user-cycle-1',
      title: 'Corner Villa with Garden Photos',
      price: 9200000,
      location: 'Sheikh Zayed, Giza',
      bedrooms: 4,
      bathrooms: 3,
      area: 310,
      propertyType: 'Villa',
      status: 'For Sale',
      isVerified: false,
      verificationStatus: 'Pending',
      listingState: 'Live',
      authorUid: 'usr_regular_buyer_123',
      imageUrl: 'data:image/jpeg;base64,/9j/4AAQ',
      images: ['data:image/jpeg;base64,/9j/4AAQ'],
    };

    const useCase = new FilterPropertiesUseCase();
    const visible = useCase.execute([userSubmittedProp], {
      ...DEFAULT_PROPERTY_FILTER_CRITERIA,
    });

    expect(visible).toHaveLength(1);
    expect(visible[0].id).toBe('prop-user-cycle-1');
    expect(visible[0].imageUrl).toBeTruthy();
  });

  it('renders Google OAuth register button cleanly in Arabic RTL layout', () => {
    render(
      React.createElement(AuthForm, {
        type: 'register',
        onSwitch: vi.fn(),
        onSubmit: vi.fn(),
        t: TRANSLATIONS.ar,
        isRtl: true,
      })
    );

    expect(screen.getByRole('button', { name: TRANSLATIONS.ar.auth_google })).toBeInTheDocument();
  });

  it('strips accidental surrounding quotes and whitespace from Vercel S3 storage env vars', async () => {
    const backup = {
      AWS_REGION: process.env.AWS_REGION,
      AWS_ENDPOINT_URL_S3: process.env.AWS_ENDPOINT_URL_S3,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      NEON_STORAGE_BUCKET: process.env.NEON_STORAGE_BUCKET,
    };
    try {
      process.env.AWS_REGION = ' "eu-central-1" ';
      process.env.AWS_ENDPOINT_URL_S3 = '"https://s3.eu-central-1.storage.neon.tech"';
      process.env.AWS_ACCESS_KEY_ID = '"AKIA_QUOTED_KEY"';
      process.env.AWS_SECRET_ACCESS_KEY = '"SECRET_QUOTED_KEY"';
      process.env.NEON_STORAGE_BUCKET = '"assets"';

      expect(isNeonStorageConfigured()).toBe(true);
      expect(getNeonStorageBucket()).toBe('assets');
      expect(getNeonStorageEndpoint()).toBe('https://s3.eu-central-1.storage.neon.tech');

      const presigned = await createPresignedUploadUrl('properties/p1/hero.jpg', 'image/jpeg');
      expect(presigned.bucket).toBe('assets');
      expect(presigned.uploadUrl).toContain('https://s3.eu-central-1.storage.neon.tech/assets/properties/p1/hero.jpg');
    } finally {
      for (const [k, v] of Object.entries(backup)) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
    }
  });
});
