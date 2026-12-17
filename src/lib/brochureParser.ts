/**
 * Pure, defensive JSON & numeric parsing and multi-batch merging helpers
 * for AI real-estate brochure extraction (SRP, 100% unit-testable).
 */

const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const EASTERN_ARABIC_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/** Converts Arabic-Indic / Persian numerals into ASCII 0–9 digits. */
export function normalizeDigits(input: string): string {
  return String(input || '')
    .replace(/[٠-٩]/g, (ch) => String(ARABIC_INDIC_DIGITS.indexOf(ch)))
    .replace(/[۰-۹]/g, (ch) => String(EASTERN_ARABIC_DIGITS.indexOf(ch)));
}

/**
 * Parses numbers commonly printed in Egyptian real-estate brochures:
 * - numbers (`12500000`)
 * - comma-formatted strings (`"12,500,000 EGP"`, `"١٢٬٥٠٠٬٠٠٠ جنيه"`)
 * - million/thousand shorthands (`"12.5M"`, `"12.5 million"`, `"12.5 مليون"`, `"850K"`, `"850 ألف"`)
 * Returns `null` if the input does not represent a finite non-negative number.
 */
export function parseBrochureNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string') return null;

  const cleaned = normalizeDigits(value).replace(/[\u066C,_\s]+/g, ' ').trim();
  if (!cleaned || /^-/.test(cleaned)) return null;

  const lower = cleaned.toLowerCase();
  let multiplier = 1;
  if (
    /(?:^|[\d\s])(?:bn|billion|مليار)(?:$|[^a-z\u0600-\u06FF])/i.test(lower) ||
    /\d\s*b\b/i.test(lower)
  ) {
    multiplier = 1_000_000_000;
  } else if (
    /(?:^|[\d\s])(?:m|mn|mill?|million|مليون|ملايين)(?:$|[^a-z\u0600-\u06FF])/i.test(lower) &&
    !/m2|m²|sqm|متر/i.test(lower)
  ) {
    multiplier = 1_000_000;
  } else if (/(?:^|[\d\s])(?:k|thousand|ألف|الف)(?:$|[^a-z\u0600-\u06FF])/i.test(lower)) {
    multiplier = 1_000;
  }

  // Strip thousand separators (commas, Arabic thousands separator, spaces between digits)
  const compact = normalizeDigits(value)
    .replace(/[\u066B]/g, '.')
    .replace(/[\u066C,]/g, '');
  const match = compact.match(/\d+(?:\.\d+)?/);
  if (!match) return null;

  const parsed = Number(match[0]) * multiplier;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Strips prototype-polluting keys from an untrusted parsed JSON object. */
export function sanitizePlainObject(obj: unknown): Record<string, any> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out: Record<string, any> = {};
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = (obj as Record<string, unknown>)[key];
  }
  return out;
}

/**
 * Extracts and parses a JSON object (or first element of a JSON array) from
 * raw AI text output, tolerating `<think>` blocks, markdown fences, or prose
 * wrappers around the JSON payload.
 */
export function extractJsonFromAiText(rawText: string): Record<string, any> {
  const stripped = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!stripped) {
    throw new Error('EMPTY_AI_RESPONSE: Model returned an empty response.');
  }

  const tryParse = (candidate: string): Record<string, any> | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return sanitizePlainObject(parsed[0]);
      if (parsed && typeof parsed === 'object') return sanitizePlainObject(parsed);
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(stripped);
  if (direct) return direct;

  // Locate outermost balanced JSON object `{ ... }`
  const start = stripped.indexOf('{');
  if (start !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < stripped.length; i++) {
      const ch = stripped[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const slice = stripped.slice(start, i + 1);
            const found = tryParse(slice);
            if (found) return found;
            break;
          }
        }
      }
    }
  }

  throw new Error('INVALID_AI_JSON: Could not parse extracted brochure data as JSON.');
}

function isNonEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0;
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

/**
 * Merges a subsequent brochure batch extraction into the base extraction
 * without erasing already-extracted fields, deduplicating units, payment plans,
 * amenities, and payment methods, and combining additional description notes.
 */
export function mergeBrochureExtractions(
  base: Record<string, any>,
  next: Record<string, any>
): Record<string, any> {
  const merged: Record<string, any> = sanitizePlainObject(base);
  const incoming = sanitizePlainObject(next);

  const scalarKeys = [
    'title',
    'propertyType',
    'status',
    'currency',
    'pricePeriod',
    'location',
    'compound',
    'developer',
    'deliveryDate',
    'finishing',
    'floor',
    'view',
    'village',
    'contactPhone',
    'phase',
    'unitModel',
    'unitCode',
    'buildingType',
    'floorsDescription',
  ];

  for (const key of scalarKeys) {
    if (!isNonEmptyValue(merged[key]) && isNonEmptyValue(incoming[key])) {
      merged[key] = incoming[key];
    }
  }

  const numericMinKeys = ['price', 'area', 'bedrooms', 'bathrooms', 'guests', 'gardenArea', 'roofArea', 'maintenanceFee', 'projectAreaFeddan', 'greenSpacePercent'];
  for (const key of numericMinKeys) {
    const baseNum = parseBrochureNumber(merged[key]);
    const nextNum = parseBrochureNumber(incoming[key]);
    if (baseNum === null || baseNum === 0) {
      if (nextNum !== null && nextNum > 0) merged[key] = nextNum;
    } else if (nextNum !== null && nextNum > 0 && (key === 'price' || key === 'area')) {
      merged[key] = Math.min(baseNum, nextNum);
    }
  }

  const baseAreaTo = parseBrochureNumber(merged.areaTo);
  const nextAreaTo = parseBrochureNumber(incoming.areaTo);
  if (nextAreaTo !== null && nextAreaTo > 0) {
    merged.areaTo = baseAreaTo ? Math.max(baseAreaTo, nextAreaTo) : nextAreaTo;
  }

  for (const boolKey of ['furnished', 'isResale', 'yallaSahel']) {
    if (incoming[boolKey] === true) merged[boolKey] = true;
  }

  // Deduplicated string arrays
  for (const arrKey of ['amenities', 'paymentMethods', 'financing']) {
    const combined = new Set<string>([
      ...(Array.isArray(merged[arrKey]) ? merged[arrKey].filter((x: unknown) => typeof x === 'string') : []),
      ...(Array.isArray(incoming[arrKey]) ? incoming[arrKey].filter((x: unknown) => typeof x === 'string') : []),
    ]);
    if (combined.size > 0) merged[arrKey] = Array.from(combined);
  }

  // Deduplicated payment plans
  const existingPlans = Array.isArray(merged.paymentPlans) ? merged.paymentPlans : [];
  const incomingPlans = Array.isArray(incoming.paymentPlans) ? incoming.paymentPlans : [];
  if (existingPlans.length > 0 || incomingPlans.length > 0) {
    const seen = new Set<string>();
    const plans: any[] = [];
    for (const p of [...existingPlans, ...incomingPlans]) {
      if (!p || typeof p !== 'object') continue;
      const dp = parseBrochureNumber(p.downPayment);
      const yrs = parseBrochureNumber(p.years);
      const note = typeof p.note === 'string' ? p.note.trim() : '';
      if (dp === null && yrs === null && !note) continue;
      const sig = `${dp ?? ''}|${yrs ?? ''}|${note.toLowerCase().slice(0, 60)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      plans.push({ downPayment: dp, years: yrs, note });
    }
    if (plans.length > 0) merged.paymentPlans = plans;
  }

  // Deduplicated units (by normalized title + area + price)
  const existingUnits = Array.isArray(merged.units) ? merged.units : [];
  const incomingUnits = Array.isArray(incoming.units) ? incoming.units : [];
  if (existingUnits.length > 0 || incomingUnits.length > 0) {
    const unitMap = new Map<string, Record<string, any>>();
    for (const rawUnit of [...existingUnits, ...incomingUnits]) {
      if (!rawUnit || typeof rawUnit !== 'object') continue;
      const u = sanitizePlainObject(rawUnit);
      const title = typeof u.title === 'string' ? u.title.trim() : '';
      const area = parseBrochureNumber(u.area);
      const price = parseBrochureNumber(u.price);
      const key = `${title.toLowerCase()}|${area ?? ''}|${price ?? ''}`;
      if (!title && area === null && price === null) continue;
      if (!unitMap.has(key)) {
        unitMap.set(key, u);
      } else {
        const prev = unitMap.get(key)!;
        unitMap.set(key, {
          ...u,
          ...prev,
          bedrooms: parseBrochureNumber(prev.bedrooms) ?? parseBrochureNumber(u.bedrooms),
          bathrooms: parseBrochureNumber(prev.bathrooms) ?? parseBrochureNumber(u.bathrooms),
          areaTo: parseBrochureNumber(prev.areaTo) ?? parseBrochureNumber(u.areaTo),
          price: parseBrochureNumber(prev.price) ?? parseBrochureNumber(u.price),
          gardenArea: parseBrochureNumber(prev.gardenArea) ?? parseBrochureNumber(u.gardenArea),
          roofArea: parseBrochureNumber(prev.roofArea) ?? parseBrochureNumber(u.roofArea),
        });
      }
    }
    if (unitMap.size > 0) merged.units = Array.from(unitMap.values());
  }

  // Merge rich descriptions without dropping prior text
  const baseDesc = typeof merged.description === 'string' ? merged.description.trim() : '';
  const nextDesc = typeof incoming.description === 'string' ? incoming.description.trim() : '';
  if (nextDesc && !baseDesc) {
    merged.description = nextDesc;
  } else if (nextDesc && baseDesc && !baseDesc.includes(nextDesc)) {
    merged.description =
      nextDesc.length > baseDesc.length * 1.35 && nextDesc.includes(baseDesc.slice(0, 60))
        ? nextDesc
        : `${baseDesc}\n\n${nextDesc}`;
  }

  return merged;
}
