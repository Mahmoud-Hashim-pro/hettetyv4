import React from 'react';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  SeoManager,
  SEO_JSONLD_SCRIPT_ID,
  DEFAULT_OG_IMAGE,
  buildPageSeoMetadata,
} from '../../src/infrastructure/seo/SeoManager';
import { Property } from '../../src/types';
import { TRANSLATIONS } from '../../src/constants';
import { PropertyDetailPage } from '../../src/features/properties/pages/PropertyDetailPage';
import { PropertyComparisonDrawer } from '../../src/features/properties/components/PropertyComparisonDrawer';
import { LegalCenterPage } from '../../src/features/legal/LegalCenterPage';
import * as firebase from '../../src/firebase';

const makeProperty = (overrides: Partial<Property> = {}): Property => ({
  id: 'prop-seo-edge-1',
  title: 'Palm Hills Golf Residence',
  description: 'Spacious family villa overlooking the golf course in 6th of October.',
  price: 15_000_000,
  currency: 'EGP',
  location: 'Sheikh Zayed, Giza',
  compound: 'Palm Hills Golf',
  developer: 'Palm Hills Developments',
  propertyType: 'Villa',
  bedrooms: 4,
  bathrooms: 4,
  area: 420,
  finishing: 'Semi-Finished',
  deliveryDate: 'Ready',
  deliveryTimeline: 'ready',
  status: 'For Sale',
  availability: 'Available',
  listingState: 'Live',
  isVerified: true,
  verificationStatus: 'Verified',
  imageUrl: 'https://cdn.hettety.com/palm-villa.jpg',
  images: ['https://cdn.hettety.com/palm-villa.jpg'],
  authorUid: 'owner-1',
  publishDate: '2026-08-01',
  ...overrides,
});

describe('Tier 1 — SEO Metadata Edge Cases, Robots Policy & Critical UI Flows', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('SeoManager & buildPageSeoMetadata security and crawler hygiene', () => {
    it('strips data:, blob:, and javascript: URIs from og:image, twitter:image, and JSON-LD image', () => {
      const propWithUnsafeImages = makeProperty({
        imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA',
        images: [
          'blob:https://hettety.vercel.app/550e8400-e29b-41d4-a716-446655440000',
          'java\nscript:alert(1)',
        ],
      });

      const manager = new SeoManager('https://hettety.vercel.app');
      const meta = buildPageSeoMetadata('property', {
        isRtl: false,
        property: propWithUnsafeImages,
      });
      manager.apply(meta);

      expect(meta.ogImage).toBe(DEFAULT_OG_IMAGE);
      expect(
        document.head.querySelector('meta[property="og:image"]')?.getAttribute('content')
      ).toBe(DEFAULT_OG_IMAGE);
      expect(
        document.head.querySelector('meta[name="twitter:image"]')?.getAttribute('content')
      ).toBe(DEFAULT_OG_IMAGE);

      const jsonLdScript = document.getElementById(SEO_JSONLD_SCRIPT_ID);
      expect(jsonLdScript).not.toBeNull();
      const parsed = JSON.parse(jsonLdScript!.textContent || '{}');
      const listingNode = (parsed['@graph'] as any[]).find(
        (node) => node['@type'] === 'RealEstateListing'
      );
      expect(listingNode).toBeDefined();
      expect(listingNode.image).toEqual([DEFAULT_OG_IMAGE]);
    });

    it('sets localized og:locale and og:locale:alternate in both LTR (en_US/ar_EG) and RTL (ar_EG/en_US)', () => {
      const manager = new SeoManager('https://hettety.vercel.app');

      manager.apply(buildPageSeoMetadata('listings', { isRtl: false }));
      expect(
        document.head.querySelector('meta[property="og:locale"]')?.getAttribute('content')
      ).toBe('en_US');
      expect(
        document.head.querySelector('meta[property="og:locale:alternate"]')?.getAttribute('content')
      ).toBe('ar_EG');

      manager.apply(buildPageSeoMetadata('listings', { isRtl: true }));
      expect(
        document.head.querySelector('meta[property="og:locale"]')?.getAttribute('content')
      ).toBe('ar_EG');
      expect(
        document.head.querySelector('meta[property="og:locale:alternate"]')?.getAttribute('content')
      ).toBe('en_US');
    });

    it('marks #3d, Draft/Removed/archived properties, missing property/project entities, and unknown routes as noindex, nofollow', () => {
      const manager = new SeoManager('https://hettety.vercel.app');

      const cases = [
        buildPageSeoMetadata('3d', { isRtl: false }),
        buildPageSeoMetadata('property', {
          isRtl: false,
          property: makeProperty({ listingState: 'Draft' }),
        }),
        buildPageSeoMetadata('property', {
          isRtl: false,
          property: makeProperty({ listingState: 'Removed' }),
        }),
        buildPageSeoMetadata('property', {
          isRtl: false,
          property: makeProperty({ status: 'archived' as any }),
        }),
        buildPageSeoMetadata('property', { isRtl: false, property: null }),
        buildPageSeoMetadata('project', { isRtl: false, projectName: null }),
        buildPageSeoMetadata('nonexistent-route' as any, { isRtl: false }),
      ];

      for (const meta of cases) {
        expect(meta.noIndex).toBe(true);
        manager.apply(meta);
        expect(
          document.head.querySelector('meta[name="robots"]')?.getAttribute('content')
        ).toBe('noindex, nofollow');
      }
    });

    it('renders a single #hettety-seo-jsonld tag and no duplicate #listing-jsonld when viewing PropertyDetailPage', () => {
      vi.spyOn(firebase, 'getDocs').mockResolvedValue({ docs: [] } as any);
      const prop = makeProperty();
      const manager = new SeoManager('https://hettety.vercel.app');
      manager.apply(buildPageSeoMetadata('property', { isRtl: false, property: prop }));

      render(
        <PropertyDetailPage
          property={prop}
          onBack={vi.fn()}
          onPurchase={vi.fn()}
          t={TRANSLATIONS.en}
          isRtl={false}
        />
      );

      expect(document.getElementById('listing-jsonld')).toBeNull();
      const jsonLdScripts = document.querySelectorAll('script[type="application/ld+json"]');
      expect(jsonLdScripts.length).toBe(1);
      expect(jsonLdScripts[0].id).toBe(SEO_JSONLD_SCRIPT_ID);
    });
  });

  describe('public/robots.txt crawler directives', () => {
    it('explicitly allows /api/storage for property media crawling while blocking /api/ and /admin', () => {
      const robotsPath = path.resolve(process.cwd(), 'public/robots.txt');
      const content = fs.readFileSync(robotsPath, 'utf-8');

      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const allowStorageIdx = lines.findIndex((l) => l === 'Allow: /api/storage');
      const disallowApiIdx = lines.findIndex((l) => l === 'Disallow: /api/');

      expect(allowStorageIdx).toBeGreaterThan(-1);
      expect(disallowApiIdx).toBeGreaterThan(-1);
      expect(allowStorageIdx).toBeLessThan(disallowApiIdx);
      expect(lines).toContain('Disallow: /admin');
      expect(lines.some((l) => l.startsWith('Sitemap: https://hettety.vercel.app/sitemap.xml'))).toBe(true);
    });
  });

  describe('PropertyComparisonDrawer 4-unit cap', () => {
    it('enforces the 4-item display cap even when more than 4 properties are passed', () => {
      const fiveProps = [1, 2, 3, 4, 5].map((i) =>
        makeProperty({
          id: `comp-prop-${i}`,
          title: `Compare Unit ${i}`,
          price: 5_000_000 * i,
          area: 150 + i * 25,
        })
      );

      render(
        <PropertyComparisonDrawer
          properties={fiveProps}
          isOpen={true}
          onOpen={vi.fn()}
          onClose={vi.fn()}
          onRemove={vi.fn()}
          onClearAll={vi.fn()}
          isRtl={false}
        />
      );

      expect(screen.getByText('4 / 4')).toBeInTheDocument();
      expect(screen.queryByText('Compare Unit 5')).not.toBeInTheDocument();
      for (const i of [1, 2, 3, 4]) {
        expect(
          screen.getByRole('button', { name: `Remove Compare Unit ${i} from comparison` })
        ).toBeInTheDocument();
      }
    });
  });

  describe('LegalCenterPage heading, unsupported upload guard, and re-presigned view URLs', () => {
    it('renders accessible <h1>, rejects .docx uploads cleanly, and re-presigns storage paths via getDownloadURL', async () => {
      const ownerDoc = {
        id: 'doc-deed-1',
        name: 'Primary_Deed.pdf',
        type: 'application/pdf',
        size: 102400,
        uploadDate: '2026-10-12',
        ownerUid: 'legal-user-1',
        storagePath: 'user_documents/legal-user-1/Primary_Deed.pdf',
        content: '/api/storage?action=file&path=user_documents%2Flegal-user-1%2FPrimary_Deed.pdf',
        reviewStatus: 'Uploaded',
      };

      const originalCurrentUser = (firebase.auth as any).currentUser;
      (firebase.auth as any).currentUser = {
        uid: 'legal-user-1',
        email: 'owner@hettety.com',
        getIdToken: async () => 'test_token_legal',
      };

      vi.spyOn(firebase, 'onSnapshot').mockImplementation((_q: any, onNext: any) => {
        onNext({
          docs: [{ id: ownerDoc.id, data: () => ownerDoc }],
        });
        return vi.fn();
      });

      const getDownloadSpy = vi
        .spyOn(firebase, 'getDownloadURL')
        .mockResolvedValue('https://signed.example.com/fresh-presigned-deed.pdf');

      try {
        const { container } = render(
          <LegalCenterPage
            t={TRANSLATIONS.en}
            isRtl={false}
            userEmail="owner@hettety.com"
          />
        );

        const heading = screen.getByRole('heading', { level: 1 });
        expect(heading).toHaveTextContent(TRANSLATIONS.en.legal_title);

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
        expect(fileInput).not.toBeNull();

        const docxFile = new File(['PK\u0003\u0004'], 'contract.docx', {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        });
        fireEvent.change(fileInput, { target: { files: [docxFile] } });

        await waitFor(() => {
          expect(screen.getByText(/Unsupported file type/i)).toBeInTheDocument();
        });

        const viewBtn = screen.getByRole('button', {
          name: /^View$/i,
        });
        fireEvent.click(viewBtn);

        await waitFor(() => {
          expect(getDownloadSpy).toHaveBeenCalledTimes(1);
        });
      } finally {
        (firebase.auth as any).currentUser = originalCurrentUser;
      }
    });
  });
});
