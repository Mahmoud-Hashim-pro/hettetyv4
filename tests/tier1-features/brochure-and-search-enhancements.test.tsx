import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import {
  normalizeDigits,
  parseBrochureNumber,
  extractJsonFromAiText,
  mergeBrochureExtractions,
} from '../../src/lib/brochureParser';
import { batchBrochurePages } from '../../src/lib/brochurePages';
import {
  matchesSearchQuery,
  filterAndSortProperties,
  DEFAULT_PROPERTY_FILTER_CRITERIA,
} from '../../src/core/use-cases/FilterPropertiesUseCase';
import RealEstateAdvisor from '../../src/components/RealEstateAdvisor';
import { TRANSLATIONS } from '../../src/constants';
import { Property } from '../../src/types';
import * as firebase from '../../src/firebase';

const makeProp = (
  overrides: Partial<Property> & Pick<Property, 'id' | 'title' | 'location' | 'propertyType' | 'price' | 'area'>
): Property => ({
  bedrooms: 3,
  bathrooms: 3,
  isVerified: true,
  status: 'For Sale',
  availability: 'Available',
  imageUrl: 'https://example.test/prop.jpg',
  ...overrides,
});

const SAMPLE_INVENTORY: Property[] = [
  makeProp({
    id: 'cp-1',
    title: 'Chillout Park Standalone Villa',
    location: 'West Cairo',
    compound: 'Chillout Park',
    developer: 'Mountain View',
    propertyType: 'Villa',
    price: 24_000_000,
    area: 280,
    bedrooms: 4,
    bathrooms: 4,
  }),
  makeProp({
    id: 'hp-1',
    title: 'Hyde Park Central Townhouse Middle',
    location: 'New Cairo',
    compound: 'Hyde Park Central',
    developer: 'Hyde Park',
    propertyType: 'Townhouse',
    price: 16_500_000,
    area: 212,
  }),
  makeProp({
    id: 'nc-1',
    title: 'Capital Residence Apartment',
    location: 'New Capital',
    compound: 'Capital Residence',
    description: 'Easy highway link to West Cairo and R7.',
    propertyType: 'Apartment',
    price: 6_000_000,
    area: 145,
    bedrooms: 2,
    bathrooms: 2,
  }),
  makeProp({
    id: 'iv-1',
    title: 'iVilla Garden Roof',
    location: 'Fifth Settlement',
    compound: 'iCity',
    propertyType: 'Duplex',
    price: 14_000_000,
    area: 220,
  }),
  makeProp({
    id: 'sa-1',
    title: 'Marassi Bay Chalet',
    location: 'Sidi Abdel Rahman',
    compound: 'Marassi',
    village: 'Marassi',
    propertyType: 'Chalet',
    price: 18_000_000,
    area: 130,
    bedrooms: 2,
    bathrooms: 2,
  }),
  makeProp({
    id: 'sa-2',
    title: 'Hacienda West Chalet',
    location: 'North Coast',
    compound: 'Hacienda West',
    village: 'Hacienda West',
    propertyType: 'Chalet',
    price: 19_000_000,
    area: 140,
    bedrooms: 2,
    bathrooms: 2,
  }),
  makeProp({
    id: 'zm-1',
    title: 'Zamalek Nile Apartment',
    location: 'Zamalek',
    propertyType: 'Apartment',
    price: 22_000_000,
    area: 240,
  }),
];

describe('Tier 1 — AI Brochure Parser, Bilingual Destination Search & Advisor Chat History', () => {
  describe('1. brochureParser & batchBrochurePages', () => {
    it('parses Egyptian brochure numbers, Arabic digits, and shorthand suffixes without misreading m²', () => {
      expect(normalizeDigits('١٢٣٤٥٦٧٨٩٠ / ۴۵۶')).toBe('1234567890 / 456');
      expect(parseBrochureNumber(12_500_000)).toBe(12_500_000);
      expect(parseBrochureNumber('12,500,000 EGP')).toBe(12_500_000);
      expect(parseBrochureNumber('١٢٬٥٠٠٬٠٠٠ جنيه')).toBe(12_500_000);
      expect(parseBrochureNumber('12.5M')).toBe(12_500_000);
      expect(parseBrochureNumber('12.5 مليون')).toBe(12_500_000);
      expect(parseBrochureNumber('850K')).toBe(850_000);
      expect(parseBrochureNumber('1.2bn')).toBe(1_200_000_000);
      expect(parseBrochureNumber('136 m²')).toBe(136);
      expect(parseBrochureNumber('136 m2')).toBe(136);
      expect(parseBrochureNumber('٢٥٠ م٢')).toBe(250);
      expect(parseBrochureNumber('0%')).toBe(0);
      expect(parseBrochureNumber(-500)).toBeNull();
      expect(parseBrochureNumber('-500')).toBeNull();
      expect(parseBrochureNumber('TBD')).toBeNull();
    });

    it('extracts JSON from fenced/wrapped/<think> AI output and strips prototype-polluting keys', () => {
      const raw = `<think>Reading floor plan page 3...</think>
Here is the extracted data:
\`\`\`json
{"title":"Hyde Park","price":15000000,"__proto__":{"polluted":true},"constructor":"bad"}
\`\`\`
Hope this helps!`;
      const parsed = extractJsonFromAiText(raw);
      expect(parsed.title).toBe('Hyde Park');
      expect(parsed.price).toBe(15_000_000);
      expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(parsed, 'constructor')).toBe(false);
      expect(({} as any).polluted).toBeUndefined();
    });

    it('merges multi-batch extractions without dropping prior values and deduplicates arrays', () => {
      const base = {
        title: 'Chillout Park',
        price: 20_000_000,
        area: 210,
        areaTo: 240,
        description: 'Overview of the masterplan with wide central parks.',
        amenities: ['Clubhouse', 'Security'],
        paymentPlans: [{ downPayment: '10%', years: 8, note: 'Standard' }],
        units: [{ title: 'Townhouse Middle', area: '210', price: '20M', bedrooms: 3 }],
      };
      const next = {
        title: 'Should Not Overwrite',
        developer: 'Mountain View',
        price: '16.5M',
        area: 185,
        areaTo: 310,
        description: 'Phase 2 adds a medical hub, clubhouse, and jogging trails.',
        amenities: ['Security', 'Lagoons'],
        paymentPlans: [
          { downPayment: 10, years: 8, note: 'standard' },
          { downPayment: 5, years: 9, note: 'Launch offer' },
        ],
        units: [
          { title: 'Townhouse Middle', area: 210, price: 20_000_000, bathrooms: 3 },
          { title: 'iVilla Roof', area: 185, price: 16_500_000, bedrooms: 3 },
        ],
      };

      const merged = mergeBrochureExtractions(base, next);
      expect(merged.title).toBe('Chillout Park');
      expect(merged.developer).toBe('Mountain View');
      expect(merged.price).toBe(16_500_000);
      expect(merged.area).toBe(185);
      expect(merged.areaTo).toBe(310);
      expect(merged.amenities).toEqual(['Clubhouse', 'Security', 'Lagoons']);
      expect(merged.paymentPlans).toHaveLength(2);
      expect(merged.units).toHaveLength(2);
      expect(merged.units[0].bathrooms).toBe(3);
      expect(merged.description).toContain('\n\nPhase 2 adds a medical hub');
    });

    it('batches rendered brochure pages cleanly within byte budget and maxPerBatch', () => {
      const images = Array.from({ length: 10 }, (_, i) => `data:image/jpeg;base64,p${i}`);
      const pageNumbers = images.map((_, i) => i + 1);
      const byteSizes = [600, 600, 600, 600, 600, 600, 600, 600, 600, 600];

      const byBytes = batchBrochurePages(images, pageNumbers, byteSizes, 1500, 6);
      expect(byBytes.map((b) => b.pageNumbers)).toEqual([[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]]);
      expect(byBytes.every((b) => b.approxBytes <= 1500)).toBe(true);

      const byCount = batchBrochurePages(images, pageNumbers, byteSizes, 100_000, 4);
      expect(byCount.map((b) => b.pageNumbers)).toEqual([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10]]);
    });
  });

  describe('2. Bilingual corridor & multi-word search (FilterPropertiesUseCase)', () => {
    const searchIds = (query: string) =>
      filterAndSortProperties(SAMPLE_INVENTORY, {
        ...DEFAULT_PROPERTY_FILTER_CRITERIA,
        query,
      }).map((p) => p.id);

    it('matches Sheikh Zayed to West Cairo / Chillout Park without pulling in other districts from descriptions', () => {
      expect(searchIds('Sheikh Zayed')).toEqual(['cp-1']);
      expect(matchesSearchQuery('Chillout Park West Cairo Villa', 'Sheikh Zayed')).toBe(true);
      expect(matchesSearchQuery('Chillout Park West Cairo Villa', 'فيلا الشيخ زايد')).toBe(true);
      expect(matchesSearchQuery('Chillout Park West Cairo Villa', 'فيلا على الشيخ زايد')).toBe(true);
    });

    it('matches New Cairo without falsely combining New Capital + West Cairo', () => {
      expect(searchIds('New Cairo')).toEqual(['hp-1', 'iv-1']);
      expect(searchIds('New Cairo townhouse')).toEqual(['hp-1']);
      expect(searchIds('التجمع')).toEqual(['hp-1', 'iv-1']);
      expect(matchesSearchQuery('New Capital linking to West Cairo', 'New Cairo')).toBe(false);
    });

    it('extracts longest multi-word triggers first (i villa, Maadi & Zamalek) and keeps sub-destinations one-way', () => {
      expect(searchIds('i villa')).toEqual(['iv-1']);
      expect(searchIds('Maadi & Zamalek')).toEqual(['zm-1']);
      expect(searchIds('North Coast')).toEqual(['sa-1', 'sa-2']);
      expect(searchIds('Marassi')).toEqual(['sa-1']);
      expect(matchesSearchQuery('Hyde Park New Cairo', 'the of')).toBe(false);
    });
  });

  describe('3. RealEstateAdvisor Chat History Sidebar (guest localStorage persistence)', () => {
    const realFetch = globalThis.fetch;

    beforeEach(() => {
      localStorage.clear();
      (firebase.auth as any).currentUser = null;
      vi.spyOn(firebase, 'onAuthStateChanged').mockImplementation(((_a: any, cb: any) => {
        cb(null);
        return vi.fn();
      }) as any);
      Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });

      let call = 0;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('health=1')) {
          return {
            ok: true,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ healthy: true, hasApiKey: true, provider: 'gemini' }),
          } as Response;
        }
        call += 1;
        return {
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            text: call === 1 ? 'First reply about New Cairo villas.' : 'Second reply about Chillout Park.',
          }),
        } as Response;
      }) as any;
    });

    afterEach(() => {
      globalThis.fetch = realFetch;
      vi.clearAllMocks();
    });

    it('shows history sidebar when empty, saves sessions, switches between chats, and deletes them', async () => {
      render(
        <RealEstateAdvisor
          t={TRANSLATIONS.en}
          isRtl={false}
          properties={SAMPLE_INVENTORY}
          userId={null}
        />
      );

      const sidebar = screen.getByRole('complementary', { name: /Saved Consultation History/i });
      expect(within(sidebar).getByText(/No saved chats yet/i)).toBeInTheDocument();
      expect(screen.getByTitle('Chat History')).toBeInTheDocument();

      const textarea = screen.getByPlaceholderText(/Ask your real estate advisor/i);
      const sendBtn = screen.getByRole('button', { name: 'Send' });

      // Send Chat 1
      fireEvent.change(textarea, { target: { value: 'Show me villas in New Cairo' } });
      fireEvent.click(sendBtn);
      await waitFor(() => {
        expect(screen.getByText('First reply about New Cairo villas.')).toBeInTheDocument();
      });
      expect(within(sidebar).getByText('Show me villas in New Cairo')).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem('hettety_advisor_guest_sessions_v1') || '[]')).toHaveLength(1);

      // Start Chat 2 via sidebar New button
      fireEvent.click(within(sidebar).getByTitle('Start a new chat'));
      expect(screen.queryByText('First reply about New Cairo villas.')).not.toBeInTheDocument();

      fireEvent.change(textarea, { target: { value: 'Tell me about Chillout Park' } });
      fireEvent.click(sendBtn);
      await waitFor(() => {
        expect(screen.getByText('Second reply about Chillout Park.')).toBeInTheDocument();
      });
      expect(within(sidebar).getByText('Tell me about Chillout Park')).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem('hettety_advisor_guest_sessions_v1') || '[]')).toHaveLength(2);

      // Switch back to Chat 1
      fireEvent.click(within(sidebar).getByText('Show me villas in New Cairo'));
      expect(screen.getByText('First reply about New Cairo villas.')).toBeInTheDocument();

      // Delete Chat 1
      fireEvent.click(within(sidebar).getByLabelText('Delete chat Show me villas in New Cairo'));
      expect(within(sidebar).queryByText('Show me villas in New Cairo')).not.toBeInTheDocument();
      expect(screen.queryByText('First reply about New Cairo villas.')).not.toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem('hettety_advisor_guest_sessions_v1') || '[]')).toHaveLength(1);
    });
  });
});
