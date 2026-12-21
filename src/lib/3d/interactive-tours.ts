/**
 * HETTETY — Hosted Interactive 3D Concept Models Registry
 *
 * Centralizes allowlisted same-origin Three.js HTML concept tours served from
 * `/tours/*.html`. Models are strictly labelled as illustrative concept models
 * (never presented as metric-calibrated surveys or 3DGS reconstructions).
 */

export interface InteractiveTourCatalogItem {
  id: string;
  url: string;
  thumbnailUrl: string;
  titleEn: string;
  titleAr: string;
  projectEn: string;
  projectAr: string;
  unitTypeEn: string;
  unitTypeAr: string;
  specsEn: string;
  specsAr: string;
  disclaimerEn: string;
  disclaimerAr: string;
  /** Exact production property IDs matched by unit type, area, and floor count. */
  matchedPropertyIds: readonly string[];
}

const HOSTED_INTERACTIVE_TOUR_PATH_REGEX = /^\/tours\/[a-z0-9][a-z0-9._-]*\.html$/i;

export const HOSTED_INTERACTIVE_TOURS: readonly InteractiveTourCatalogItem[] = [
  {
    id: 'chillout-park-townhouse-3d',
    url: '/tours/chillout-park-townhouse-3d.html',
    thumbnailUrl: '/tours/chillout-park-townhouse-thumb.jpg',
    titleEn: 'Townhouse 3BR — Interactive 3D Concept Model',
    titleAr: 'تاون هاوس 3 غرف — مجسم 3D تفاعلي',
    projectEn: 'The Central Park · Chillout Park',
    projectAr: 'ذا سنترال بارك · تشيل أوت بارك',
    unitTypeEn: 'Townhouse',
    unitTypeAr: 'تاون هاوس',
    specsEn: '185 m² BUA · 295 m² Total · 100 m² Outdoor · 10 m² Parking',
    specsAr: '185 م² مباني · 295 م² إجمالي · 100 م² خارجي · 10 م² باركينج',
    disclaimerEn:
      'Illustrative 3D concept model drawn from floor-plan reference. Dimensions and furniture are approximate.',
    disclaimerAr:
      'مجسم استرشادي مرسوم من صورة المسقط؛ المقاسات والارتفاعات والفرش تقريبية وليست بديلاً عن الرسومات المعتمدة.',
    matchedPropertyIds: ['proper_a135b0a26c184603'],
  },
  {
    id: 'apartment-3d',
    url: '/tours/apartment-3d.html',
    thumbnailUrl: '/tours/apartment-thumb.jpg',
    titleEn: '2BR Apartment — Interactive 3D Concept Model',
    titleAr: 'مجسم الشقة — غرفتين نوم (نموذج 3D تفاعلي)',
    projectEn: 'Interactive Concept Showcase',
    projectAr: 'نموذج عرض تفاعلي',
    unitTypeEn: 'Apartment',
    unitTypeAr: 'شقة',
    specsEn: 'Living & Dining · Kitchen · Master · Kids Room · Bath · Balcony',
    specsAr: 'ريسبشن وسفرة · مطبخ · ماستر · أطفال · حمام · بلكونة',
    disclaimerEn:
      'Illustrative concept model built from a single visual reference. Layout and dimensions are approximate.',
    disclaimerAr:
      'مجسم استرشادي مبني على صورة تصورية واحدة؛ التقسيم والمقاسات تقريبية وليست مسقطاً معتمداً.',
    matchedPropertyIds: [],
  },
];

/** Returns true strictly for safe same-origin `/tours/<slug>.html` paths (no traversal, query, or scheme). */
export function isHostedInteractiveTourUrl(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\')) return false;
  return HOSTED_INTERACTIVE_TOUR_PATH_REGEX.test(trimmed);
}

/** Finds catalog metadata for a hosted interactive tour URL, if registered. */
export function findHostedInteractiveTour(raw?: string | null): InteractiveTourCatalogItem | undefined {
  if (!isHostedInteractiveTourUrl(raw)) return undefined;
  const target = raw!.trim().toLowerCase();
  return HOSTED_INTERACTIVE_TOURS.find((item) => item.url.toLowerCase() === target);
}

/** Resolves a property's digitalTwinUrl, falling back to an exact catalog match by property ID. */
export function resolvePropertyDigitalTwinUrl(property: {
  id?: string;
  digitalTwinUrl?: string | null;
}): string | undefined {
  if (property.digitalTwinUrl && property.digitalTwinUrl.trim()) {
    return property.digitalTwinUrl;
  }
  if (!property.id) return undefined;
  const hit = HOSTED_INTERACTIVE_TOURS.find((item) => item.matchedPropertyIds.includes(property.id!));
  return hit?.url;
}
