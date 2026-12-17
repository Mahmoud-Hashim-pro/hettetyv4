/**
 * HETTETY Clean Architecture — Property Filtering & Sorting Engine
 *
 * Implements the Specification Pattern + Strategy Pattern (SOLID: SRP & OCP):
 * - Each filter facet is an isolated, pure PropertySpecification.
 * - Each sort order is an isolated, pure PropertySortComparator strategy.
 * - Extending with new filter rules or sort modes requires registering a new
 *   specification/strategy without rewriting core execution logic.
 * - Strictly truthful: ZERO demo/fallback property injection on empty inventory.
 */

import {
  Property,
  PropertyFilterCriteria,
  PropertySortOption,
  DEFAULT_PROPERTY_FILTER_CRITERIA,
} from '../domain/entities';

export interface PropertySpecification {
  readonly name: string;
  isActive(criteria: PropertyFilterCriteria): boolean;
  isSatisfiedBy(property: Property, criteria: PropertyFilterCriteria): boolean;
}

export type PropertySortComparator = (a: Property, b: Property) => number;

export interface DistrictFacet {
  name: string;
  count: number;
}

const COASTAL_REGEX =
  /ساحل|sahel|north coast|الساحل|مارينا|marina|marassi|مراسي|راس الحكمة|رأس الحكمة|ras el|hacienda|هاسيندا|العلمين|alamein|بورتو|porto|جايا|gaia|سيدي عبد|sidi abdel|فوكا|fouka|سيدي حنيش|sidi heneish|أمواج|amwaj/i;

const READY_REGEX = /ready|immediate|move[\s-]?in|فوري|جاهز/i;
const OFF_PLAN_LONG_REGEX = /3\+|off[\s-]?plan|تحت الإنشاء|2029|2030|2031|2032/i;

/** Returns true ONLY when the property has a genuine 3D reconstruction or digital twin asset URL. */
export function hasReal3DTour(property: Property): boolean {
  const assetUrl = property.threeDTour?.assetUrl?.trim();
  const twinUrl = property.digitalTwinUrl?.trim();
  return Boolean(assetUrl || twinUrl);
}

/** Returns true when a property has valid numeric price and area for price/m² calculation. */
export function getPricePerSqm(property: Property): number | null {
  if (
    typeof property.price !== 'number' ||
    !Number.isFinite(property.price) ||
    property.price <= 0 ||
    typeof property.area !== 'number' ||
    !Number.isFinite(property.area) ||
    property.area <= 0
  ) {
    return null;
  }
  return Math.round(property.price / property.area);
}

/** Parses a numeric filter string cleanly, returning null if empty or non-numeric. */
function parseNumericBound(raw: string | number | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  const str = String(raw).trim();
  if (!str) return null;
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
}

/** Extracts a 4-digit year from a delivery date string if present. */
function extractYear(value?: string): number | null {
  if (!value) return null;
  const match = value.match(/\b(20\d{2})\b/);
  return match ? Number(match[1]) : null;
}

/**
 * Built-in Specifications (SRP: one predicate responsibility per specification)
 */

export const AiFilteredIdsSpecification: PropertySpecification = {
  name: 'aiFilteredIds',
  isActive: (criteria) => Array.isArray(criteria.aiFilteredIds),
  isSatisfiedBy: (property, criteria) =>
    Array.isArray(criteria.aiFilteredIds) ? criteria.aiFilteredIds.includes(property.id) : true,
};

/** Normalizes English/Arabic text (diacritics, alef/ta-marbuta, punctuation) for resilient search. */
export function normalizeSearchText(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[&/_,.\-|()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface SearchSynonymGroup {
  kind: 'location' | 'type';
  triggers: string[];
  matchTerms: string[];
}

const SEARCH_SYNONYM_GROUPS: readonly SearchSynonymGroup[] = [
  {
    kind: 'location',
    triggers: ['maadi zamalek', 'المعادي والزمالك'],
    matchTerms: ['maadi', 'zamalek', 'المعادي', 'معادي', 'الزمالك', 'زمالك', 'degla', 'دجله'],
  },
  {
    kind: 'location',
    triggers: [
      'new cairo',
      'fifth settlement',
      '5th settlement',
      'tagamoa',
      'tagamo3',
      'east cairo',
      'القاهره الجديده',
      'قاهره جديده',
      'التجمع الخامس',
      'التجمع',
      'تجمع',
      'شرق القاهره',
    ],
    matchTerms: [
      'new cairo',
      'fifth settlement',
      '5th settlement',
      'tagamoa',
      'golden square',
      'east cairo',
      'beit el watan',
      'rehab',
      'madinaty',
      'القاهره الجديده',
      'التجمع',
      'المربع الذهبي',
      'شرق القاهره',
      'بيت الوطن',
      'الرحاب',
      'مدينتي',
    ],
  },
  {
    kind: 'location',
    triggers: [
      'sheikh zayed',
      'el sheikh zayed',
      'new zayed',
      'zayed',
      '6th of october',
      '6th october',
      '6 october',
      'october gardens',
      'october',
      'west cairo',
      'الشيخ زايد',
      'شيخ زايد',
      'زايد الجديده',
      'زايد',
      '6 اكتوبر',
      'السادس من اكتوبر',
      'اكتوبر',
      'غرب القاهره',
    ],
    matchTerms: [
      'sheikh zayed',
      'new zayed',
      'zayed',
      '6th of october',
      '6th october',
      '6 october',
      'october',
      'west cairo',
      'westown',
      'green belt',
      'dahshur',
      'الشيخ زايد',
      'زايد',
      'اكتوبر',
      'غرب القاهره',
      'الحزام الاخضر',
    ],
  },
  {
    kind: 'location',
    triggers: [
      'new administrative capital',
      'administrative capital',
      'new capital',
      'nac',
      'العاصمه الاداريه الجديده',
      'العاصمه الاداريه',
      'العاصمه',
    ],
    matchTerms: [
      'new administrative capital',
      'administrative capital',
      'new capital',
      'nac',
      'r7',
      'r8',
      'acud',
      'العاصمه الاداريه',
      'العاصمه',
    ],
  },
  {
    kind: 'location',
    triggers: ['north coast', 'sahel', 'الساحل الشمالي', 'الساحل', 'ساحل'],
    matchTerms: [
      'north coast',
      'sahel',
      'ras el hekma',
      'ras al hekma',
      'hekma',
      'sidi abdel rahman',
      'sidi abdelrahman',
      'sidi heneish',
      'alamein',
      'marassi',
      'hacienda',
      'fouka',
      'marina',
      'الساحل',
      'ساحل',
      'راس الحكمه',
      'سيدي عبد الرحمن',
      'سيدي حنيش',
      'العلمين',
      'مراسي',
    ],
  },
  {
    kind: 'location',
    triggers: ['mostakbal city', 'mostakbal', 'future city', 'مدينه المستقبل', 'المستقبل'],
    matchTerms: ['mostakbal', 'future city', 'المستقبل', 'مستقبل'],
  },
  {
    kind: 'location',
    triggers: ['ain sokhna', 'el sokhna', 'sokhna', 'العين السخنه', 'السخنه'],
    matchTerms: ['ain sokhna', 'sokhna', 'galala', 'السخنه', 'الجلاله'],
  },
  {
    kind: 'location',
    triggers: ['maadi', 'المعادي', 'معادي'],
    matchTerms: ['maadi', 'degla', 'المعادي', 'معادي'],
  },
  {
    kind: 'location',
    triggers: ['zamalek', 'الزمالك', 'زمالك'],
    matchTerms: ['zamalek', 'الزمالك', 'زمالك'],
  },
  {
    kind: 'type',
    triggers: ['townhouse', 'town house', 'تاون هاوس'],
    matchTerms: ['townhouse', 'town house', 'تاون هاوس'],
  },
  {
    kind: 'type',
    triggers: ['twinhouse', 'twin house', 'توين هاوس'],
    matchTerms: ['twinhouse', 'twin house', 'توين هاوس'],
  },
  {
    kind: 'type',
    triggers: ['standalone villa', 'standalone', 'villa', 'villas', 'فيلا', 'فيلات', 'فلل'],
    matchTerms: ['villa', 'standalone', 'فيلا', 'فيلات', 'فلل'],
  },
  {
    kind: 'type',
    triggers: ['apartment', 'apartments', 'apt', 'flat', 'شقه', 'شقق'],
    matchTerms: ['apartment', 'apt', 'flat', 'شقه', 'شقق'],
  },
  {
    kind: 'type',
    triggers: ['duplex', 'i villa', 'ivilla', 'دوبلكس', 'اي فيلا'],
    matchTerms: ['duplex', 'i villa', 'ivilla', 'دوبلكس', 'اي فيلا'],
  },
  {
    kind: 'type',
    triggers: ['penthouse', 'بنتهاوس', 'بينتهاوس'],
    matchTerms: ['penthouse', 'بنتهاوس', 'بينتهاوس'],
  },
  {
    kind: 'type',
    triggers: ['studio', 'ستوديو', 'استوديو'],
    matchTerms: ['studio', 'ستوديو', 'استوديو'],
  },
  {
    kind: 'type',
    triggers: ['chalet', 'chalets', 'شاليه', 'شاليهات'],
    matchTerms: ['chalet', 'شاليه', 'شاليهات'],
  },
  {
    kind: 'type',
    triggers: ['office', 'offices', 'مكتب', 'مكاتب', 'اداري'],
    matchTerms: ['office', 'administrative', 'مكتب', 'مكاتب', 'اداري'],
  },
  {
    kind: 'type',
    triggers: ['retail', 'shop', 'commercial', 'محل', 'تجاري'],
    matchTerms: ['retail', 'shop', 'commercial', 'محل', 'تجاري'],
  },
  {
    kind: 'type',
    triggers: ['land', 'plot', 'ارض', 'اراضي'],
    matchTerms: ['land', 'plot', 'ارض', 'اراضي'],
  },
];

const SEARCH_STOP_WORDS = new Set(['in', 'at', 'of', 'the', 'and', 'for', 'or', 'في', 'من', 'علي', 'و']);

const SORTED_SYNONYM_TRIGGERS: ReadonlyArray<{ trigger: string; group: SearchSynonymGroup }> =
  SEARCH_SYNONYM_GROUPS.flatMap((group) => group.triggers.map((trigger) => ({ trigger, group }))).sort(
    (a, b) => b.trigger.length - a.trigger.length
  );

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholePhrase(paddedHaystack: string, normalizedPhrase: string): boolean {
  if (!normalizedPhrase) return false;
  if (paddedHaystack.includes(` ${normalizedPhrase} `)) return true;
  // Allow substring match for longer tokens (>= 4 chars, e.g. "hyde", "chillout", "october")
  if (normalizedPhrase.length >= 4 && paddedHaystack.includes(normalizedPhrase)) return true;
  return false;
}

/**
 * Matches a property haystack against a bilingual, multi-word, or corridor-alias query.
 * Atomic district/type phrases (e.g. "New Cairo", "Sheikh Zayed", "i villa", "فيلا") are
 * extracted longest-first so "New Cairo" never falsely matches "New Capital" + "West Cairo",
 * and "i villa" is never consumed by the shorter "villa" trigger.
 */
export function matchesSearchQuery(
  rawHaystack: string,
  rawQuery: string,
  options?: { locationHaystack?: string }
): boolean {
  const haystack = normalizeSearchText(rawHaystack);
  const query = normalizeSearchText(rawQuery);
  if (!query) return true;
  if (!haystack) return false;

  const hasScopedLocation = options?.locationHaystack !== undefined;
  const locationHaystack = hasScopedLocation
    ? normalizeSearchText(options!.locationHaystack!)
    : haystack;

  const paddedHaystack = ` ${haystack} `;
  const paddedLocationHaystack = ` ${locationHaystack} `;
  let remaining = ` ${query} `;
  const requiredGroups = new Set<SearchSynonymGroup>();

  for (const { trigger, group } of SORTED_SYNONYM_TRIGGERS) {
    const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(trigger)}(?=\\s|$)`, 'g');
    if (pattern.test(remaining)) {
      requiredGroups.add(group);
      remaining = remaining.replace(pattern, ' ');
    }
  }

  // Only allow direct full-haystack substring shortcut when no location phrase was extracted
  // (prevents a New Cairo listing whose description mentions "West Cairo" from matching "Sheikh Zayed").
  const hasLocationGroup = Array.from(requiredGroups).some((g) => g.kind === 'location');
  if ((!hasScopedLocation || !hasLocationGroup) && haystack.includes(query)) return true;

  for (const group of requiredGroups) {
    const target = group.kind === 'location' && hasScopedLocation ? paddedLocationHaystack : paddedHaystack;
    const matched = group.matchTerms.some((term) => containsWholePhrase(target, term));
    if (!matched) return false;
  }

  const leftoverTokens = remaining
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !SEARCH_STOP_WORDS.has(tok));

  if (leftoverTokens.length === 0) {
    return requiredGroups.size > 0;
  }

  return leftoverTokens.every((tok) => containsWholePhrase(paddedHaystack, tok));
}

export const TextQuerySpecification: PropertySpecification = {
  name: 'query',
  // When AI semantic IDs are explicitly active, do not double-restrict with substring matching.
  isActive: (criteria) => criteria.aiFilteredIds === null && criteria.query.trim().length > 0,
  isSatisfiedBy: (property, criteria) => {
    const locationHaystack = [
      property.location,
      property.compound,
      property.village,
      property.title,
      property.phase,
    ]
      .filter(Boolean)
      .join(' ');
    const haystack = [
      locationHaystack,
      property.developer,
      property.description,
      property.unitCode,
      property.unitModel,
      property.buildingType,
      property.propertyType,
    ]
      .filter(Boolean)
      .join(' ');
    return matchesSearchQuery(haystack, criteria.query, { locationHaystack });
  },
};

export const PropertyTypeSpecification: PropertySpecification = {
  name: 'type',
  isActive: (criteria) => Boolean(criteria.type) && criteria.type !== 'all',
  isSatisfiedBy: (property, criteria) =>
    (property.propertyType || '').trim().toLowerCase() === criteria.type.trim().toLowerCase(),
};

export const ListingStatusSpecification: PropertySpecification = {
  name: 'listingStatus',
  isActive: (criteria) => criteria.listingStatus !== 'all',
  isSatisfiedBy: (property, criteria) => property.status === criteria.listingStatus,
};

export const MinPriceSpecification: PropertySpecification = {
  name: 'minPrice',
  isActive: (criteria) => parseNumericBound(criteria.minPrice) !== null,
  isSatisfiedBy: (property, criteria) => {
    const min = parseNumericBound(criteria.minPrice);
    if (min === null) return true;
    return property.price != null && Number.isFinite(property.price) && property.price >= min;
  },
};

export const MaxPriceSpecification: PropertySpecification = {
  name: 'maxPrice',
  isActive: (criteria) => parseNumericBound(criteria.maxPrice) !== null,
  isSatisfiedBy: (property, criteria) => {
    const max = parseNumericBound(criteria.maxPrice);
    if (max === null) return true;
    return property.price != null && Number.isFinite(property.price) && property.price <= max;
  },
};

export const MinAreaSpecification: PropertySpecification = {
  name: 'minArea',
  isActive: (criteria) => parseNumericBound(criteria.minArea) !== null,
  isSatisfiedBy: (property, criteria) => {
    const min = parseNumericBound(criteria.minArea);
    if (min === null) return true;
    const effectiveArea = property.areaTo && property.areaTo > property.area ? property.areaTo : property.area;
    return effectiveArea != null && Number.isFinite(effectiveArea) && effectiveArea >= min;
  },
};

export const MaxAreaSpecification: PropertySpecification = {
  name: 'maxArea',
  isActive: (criteria) => parseNumericBound(criteria.maxArea) !== null,
  isSatisfiedBy: (property, criteria) => {
    const max = parseNumericBound(criteria.maxArea);
    if (max === null) return true;
    return property.area != null && Number.isFinite(property.area) && property.area <= max;
  },
};

export const MinBedroomsSpecification: PropertySpecification = {
  name: 'minBedrooms',
  isActive: (criteria) => criteria.minBedrooms > 0,
  isSatisfiedBy: (property, criteria) => (property.bedrooms ?? 0) >= criteria.minBedrooms,
};

export const MinBathroomsSpecification: PropertySpecification = {
  name: 'minBathrooms',
  isActive: (criteria) => criteria.minBathrooms > 0,
  isSatisfiedBy: (property, criteria) => (property.bathrooms ?? 0) >= criteria.minBathrooms,
};

export const FinishingSpecification: PropertySpecification = {
  name: 'finishing',
  isActive: (criteria) => Boolean(criteria.finishing) && criteria.finishing !== 'all',
  isSatisfiedBy: (property, criteria) => {
    const propFinishing = (property.finishing || '').trim().toLowerCase();
    const target = criteria.finishing.trim().toLowerCase();
    if (!propFinishing) return false;
    if (target === 'fully finished') {
      return propFinishing === 'fully finished' || propFinishing === 'finished';
    }
    return propFinishing === target;
  },
};

export const DeliveryTimelineSpecification: PropertySpecification = {
  name: 'deliveryTimeline',
  isActive: (criteria) => Boolean(criteria.deliveryTimeline) && criteria.deliveryTimeline !== 'all',
  isSatisfiedBy: (property, criteria) => {
    const target = criteria.deliveryTimeline.trim().toLowerCase();
    const propTimeline = (property.deliveryTimeline || '').trim().toLowerCase();
    const deliveryDate = (property.deliveryDate || '').trim();
    const currentYear = new Date().getFullYear();
    const deliveryYear = extractYear(deliveryDate);

    if (target === 'ready') {
      return propTimeline === 'ready' || READY_REGEX.test(deliveryDate);
    }

    if (target === '1-2years') {
      if (propTimeline === '1-2years') return true;
      if (READY_REGEX.test(deliveryDate)) return false;
      if (deliveryYear !== null) {
        return deliveryYear >= currentYear && deliveryYear <= currentYear + 2;
      }
      return /1[\s-]?2/i.test(deliveryDate);
    }

    if (target === '3+years') {
      if (propTimeline === '3+years') return true;
      if (deliveryYear !== null) {
        return deliveryYear >= currentYear + 3;
      }
      return OFF_PLAN_LONG_REGEX.test(deliveryDate);
    }

    return propTimeline === target || deliveryDate.toLowerCase().includes(target);
  },
};

export const DistrictSpecification: PropertySpecification = {
  name: 'district',
  isActive: (criteria) => Boolean(criteria.district) && criteria.district !== 'all',
  isSatisfiedBy: (property, criteria) => {
    const combined = `${property.location || ''} ${property.compound || ''} ${property.village || ''}`;
    return matchesSearchQuery(combined, criteria.district);
  },
};

export const VerifiedOnlySpecification: PropertySpecification = {
  name: 'verifiedOnly',
  isActive: (criteria) => criteria.verifiedOnly === true,
  isSatisfiedBy: (property) =>
    property.verificationStatus === 'Verified' ||
    (property.verificationStatus === undefined && property.isVerified === true),
};

export const Has3DOnlySpecification: PropertySpecification = {
  name: 'has3DOnly',
  isActive: (criteria) => criteria.has3DOnly === true,
  isSatisfiedBy: (property) => hasReal3DTour(property),
};

export const InstallmentsOnlySpecification: PropertySpecification = {
  name: 'installmentsOnly',
  isActive: (criteria) => criteria.installmentsOnly === true,
  isSatisfiedBy: (property) => {
    if (Array.isArray(property.paymentPlans) && property.paymentPlans.length > 0) {
      return true;
    }
    if (Array.isArray(property.paymentMethods)) {
      return property.paymentMethods.some((m) => /installment|تقسيط/i.test(m));
    }
    return false;
  },
};

export const YallaSahelOnlySpecification: PropertySpecification = {
  name: 'yallaSahelOnly',
  isActive: (criteria) => criteria.yallaSahelOnly === true,
  isSatisfiedBy: (property) => {
    if (property.yallaSahel === true) return true;
    if ((property.propertyType || '').toLowerCase() === 'chalet') return true;
    if (property.village && property.village.trim().length > 0) return true;
    return COASTAL_REGEX.test(`${property.location || ''} ${property.compound || ''}`);
  },
};

export const DEFAULT_SPECIFICATIONS: readonly PropertySpecification[] = [
  AiFilteredIdsSpecification,
  TextQuerySpecification,
  PropertyTypeSpecification,
  ListingStatusSpecification,
  MinPriceSpecification,
  MaxPriceSpecification,
  MinAreaSpecification,
  MaxAreaSpecification,
  MinBedroomsSpecification,
  MinBathroomsSpecification,
  FinishingSpecification,
  DeliveryTimelineSpecification,
  DistrictSpecification,
  VerifiedOnlySpecification,
  Has3DOnlySpecification,
  InstallmentsOnlySpecification,
  YallaSahelOnlySpecification,
];

/**
 * Built-in Sort Strategies (Strategy Pattern)
 */
export const DEFAULT_SORT_STRATEGIES: Record<PropertySortOption, PropertySortComparator> = {
  default: () => 0,
  newest: (a, b) => (b.publishDate || '').localeCompare(a.publishDate || ''),
  'price-asc': (a, b) => {
    const pa = a.price && a.price > 0 ? a.price : Number.POSITIVE_INFINITY;
    const pb = b.price && b.price > 0 ? b.price : Number.POSITIVE_INFINITY;
    return pa - pb;
  },
  'price-desc': (a, b) => (b.price || 0) - (a.price || 0),
  'price-per-sqm-asc': (a, b) => {
    const ppsmA = getPricePerSqm(a) ?? Number.POSITIVE_INFINITY;
    const ppsmB = getPricePerSqm(b) ?? Number.POSITIVE_INFINITY;
    return ppsmA - ppsmB;
  },
  'area-desc': (a, b) => (b.area || 0) - (a.area || 0),
  'name-asc': (a, b) => (a.title || '').localeCompare(b.title || ''),
  'name-desc': (a, b) => (b.title || '').localeCompare(a.title || ''),
};

/**
 * Use Case orchestrating composable Specifications and Sort Strategies.
 */
export class FilterPropertiesUseCase {
  private readonly specifications: PropertySpecification[];
  private readonly sortStrategies: Map<PropertySortOption, PropertySortComparator>;

  constructor(
    specifications: readonly PropertySpecification[] = DEFAULT_SPECIFICATIONS,
    sortStrategies: Partial<Record<PropertySortOption, PropertySortComparator>> = DEFAULT_SORT_STRATEGIES
  ) {
    this.specifications = [...specifications];
    this.sortStrategies = new Map<PropertySortOption, PropertySortComparator>(
      Object.entries({ ...DEFAULT_SORT_STRATEGIES, ...sortStrategies }) as Array<
        [PropertySortOption, PropertySortComparator]
      >
    );
  }

  /** OCP extension hook: add a new filter specification without modifying existing code. */
  public registerSpecification(spec: PropertySpecification): void {
    this.specifications.push(spec);
  }

  /** OCP extension hook: register or override a sort comparator strategy. */
  public registerSortStrategy(option: PropertySortOption, comparator: PropertySortComparator): void {
    this.sortStrategies.set(option, comparator);
  }

  /** Filters properties truthfully; never injects demo listings when empty. */
  public filter(properties: Property[], criteria: PropertyFilterCriteria): Property[] {
    if (!Array.isArray(properties) || properties.length === 0) {
      return [];
    }

    const activeSpecs = this.specifications.filter((spec) => spec.isActive(criteria));
    if (activeSpecs.length === 0) {
      return [...properties];
    }

    return properties.filter((property) =>
      activeSpecs.every((spec) => spec.isSatisfiedBy(property, criteria))
    );
  }

  /** Sorts a copy of the provided properties according to the selected strategy. */
  public sort(
    properties: Property[],
    sortBy: PropertySortOption,
    aiOrderIds?: string[] | null
  ): Property[] {
    if (properties.length <= 1) return [...properties];

    const result = [...properties];
    if (sortBy === 'default') {
      if (Array.isArray(aiOrderIds) && aiOrderIds.length > 0) {
        const orderIndex = new Map(aiOrderIds.map((id, idx) => [id, idx]));
        result.sort((a, b) => {
          const idxA = orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER;
          const idxB = orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          return idxA - idxB;
        });
      }
      return result;
    }

    const comparator = this.sortStrategies.get(sortBy);
    if (comparator) {
      result.sort(comparator);
    }
    return result;
  }

  /** Executes full filter + sort pipeline truthfully. */
  public execute(properties: Property[], criteria: PropertyFilterCriteria): Property[] {
    const filtered = this.filter(properties, criteria);
    return this.sort(filtered, criteria.sortBy, criteria.aiFilteredIds);
  }
}

const defaultUseCase = new FilterPropertiesUseCase();

/** Pure convenience function for filtering and sorting properties. */
export function filterAndSortProperties(
  properties: Property[],
  criteria: PropertyFilterCriteria
): Property[] {
  return defaultUseCase.execute(properties, criteria);
}

/** Counts total active filters across primary and advanced facets (excludes sort order). */
export function countActiveFilters(criteria: PropertyFilterCriteria): number {
  let count = 0;
  if (criteria.query.trim().length > 0) count += 1;
  if (criteria.type && criteria.type !== 'all') count += 1;
  if (criteria.listingStatus && criteria.listingStatus !== 'all') count += 1;
  if (parseNumericBound(criteria.minPrice) !== null) count += 1;
  if (parseNumericBound(criteria.maxPrice) !== null) count += 1;
  if (parseNumericBound(criteria.minArea) !== null) count += 1;
  if (parseNumericBound(criteria.maxArea) !== null) count += 1;
  if (criteria.minBedrooms > 0) count += 1;
  if (criteria.minBathrooms > 0) count += 1;
  if (criteria.finishing && criteria.finishing !== 'all') count += 1;
  if (criteria.deliveryTimeline && criteria.deliveryTimeline !== 'all') count += 1;
  if (criteria.district && criteria.district !== 'all') count += 1;
  if (criteria.verifiedOnly) count += 1;
  if (criteria.has3DOnly) count += 1;
  if (criteria.installmentsOnly) count += 1;
  if (criteria.yallaSahelOnly) count += 1;
  if (criteria.aiFilteredIds !== null && criteria.query.trim().length === 0) count += 1;
  return count;
}

/** Counts only active filters belonging to the expandable Advanced Filters drawer. */
export function countAdvancedFilters(criteria: PropertyFilterCriteria): number {
  let count = 0;
  if (criteria.listingStatus && criteria.listingStatus !== 'all') count += 1;
  if (parseNumericBound(criteria.minArea) !== null) count += 1;
  if (parseNumericBound(criteria.maxArea) !== null) count += 1;
  if (criteria.minBedrooms > 0) count += 1;
  if (criteria.minBathrooms > 0) count += 1;
  if (criteria.finishing && criteria.finishing !== 'all') count += 1;
  if (criteria.deliveryTimeline && criteria.deliveryTimeline !== 'all') count += 1;
  if (criteria.district && criteria.district !== 'all') count += 1;
  if (criteria.verifiedOnly) count += 1;
  if (criteria.has3DOnly) count += 1;
  if (criteria.installmentsOnly) count += 1;
  if (criteria.yallaSahelOnly) count += 1;
  return count;
}

/** Normalizes a property's location into a clean district label for faceted navigation. */
function normalizeDistrictLabel(location?: string): string | null {
  if (!location || !location.trim()) return null;
  const primarySegment = location.split(',')[0].trim();
  if (!primarySegment) return null;
  return primarySegment;
}

/** Extracts sorted district facets with listing counts from the active inventory. */
export function extractDistrictFacets(properties: Property[]): DistrictFacet[] {
  if (!Array.isArray(properties) || properties.length === 0) {
    return [];
  }

  const bucket = new Map<string, { label: string; count: number }>();

  for (const property of properties) {
    const label = normalizeDistrictLabel(property.location);
    if (!label) continue;
    const key = label.toLowerCase();
    const existing = bucket.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      bucket.set(key, { label, count: 1 });
    }
  }

  return Array.from(bucket.values())
    .map(({ label, count }) => ({ name: label, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export { DEFAULT_PROPERTY_FILTER_CRITERIA };
