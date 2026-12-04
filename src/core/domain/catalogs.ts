/**
 * HETTETY Domain Catalogs — Single source of truth for property & listing options.
 * Decoupled from UI components so domain formatters, filters, and forms share
 * canonical bilingual option lists without circular component imports.
 */

export interface CatalogOption {
  value: string;
  ar: string;
  en: string;
}

// Canonical payment-method values (stored in English) with bilingual labels.
export const PAYMENT_OPTIONS: CatalogOption[] = [
  { value: 'Cash', ar: 'كاش', en: 'Cash' },
  { value: 'Installments', ar: 'تقسيط', en: 'Installments' },
  { value: 'Bank Transfer', ar: 'تحويل بنكي', en: 'Bank Transfer' },
  { value: 'Mortgage', ar: 'تمويل عقاري', en: 'Mortgage' },
];

export const PROPERTY_TYPES: CatalogOption[] = [
  { value: 'Apartment', ar: 'شقة', en: 'Apartment' },
  { value: 'Villa', ar: 'فيلا', en: 'Villa' },
  { value: 'Duplex', ar: 'دوبلكس', en: 'Duplex' },
  { value: 'Penthouse', ar: 'بنتهاوس', en: 'Penthouse' },
  { value: 'Studio', ar: 'استوديو', en: 'Studio' },
  { value: 'Townhouse', ar: 'تاون هاوس', en: 'Townhouse' },
  { value: 'Chalet', ar: 'شاليه', en: 'Chalet' },
  { value: 'Office', ar: 'مكتب إداري', en: 'Office' },
  { value: 'Retail', ar: 'محل تجاري', en: 'Retail' },
  { value: 'Land', ar: 'أرض', en: 'Land' },
];

export const AMENITIES: CatalogOption[] = [
  { value: 'Clubhouse', ar: 'كلوب هاوس', en: 'Clubhouse' },
  { value: 'Swimming Pools', ar: 'حمامات سباحة', en: 'Swimming Pools' },
  { value: 'Gym', ar: 'جيم', en: 'Gym' },
  { value: 'Lagoons', ar: 'لاجونز', en: 'Lagoons' },
  { value: 'Landscape', ar: 'لاندسكيب', en: 'Landscape' },
  { value: 'Security', ar: 'أمن 24 ساعة', en: '24/7 Security' },
  { value: 'Underground Garage', ar: 'جراج تحت الأرض', en: 'Underground Garage' },
  { value: 'EV Chargers', ar: 'شواحن سيارات كهربائية', en: 'EV Chargers' },
  { value: 'Kids Area', ar: 'منطقة أطفال', en: 'Kids Area' },
  { value: 'Commercial Area', ar: 'منطقة تجارية', en: 'Commercial Area' },
  { value: 'Mosque', ar: 'مسجد', en: 'Mosque' },
  { value: 'Hotel', ar: 'فندق', en: 'Hotel' },
  { value: 'Jogging Track', ar: 'مسار جري', en: 'Jogging Track' },
  { value: 'Cycling Track', ar: 'مسار دراجات', en: 'Cycling Track' },
  { value: 'Sports Fields', ar: 'ملاعب رياضية', en: 'Sports Fields' },
  { value: 'Medical Center', ar: 'مركز طبي', en: 'Medical Center' },
];

export const FINISHING_OPTIONS: CatalogOption[] = [
  { value: '', ar: 'غير محدد', en: 'Unspecified' },
  { value: 'Not Finished', ar: 'على المحارة', en: 'Not Finished' },
  { value: 'Semi Finished', ar: 'نص تشطيب', en: 'Semi Finished' },
  { value: 'Finished', ar: 'تشطيب كامل', en: 'Finished' },
  { value: 'Fully Finished', ar: 'سوبر لوكس', en: 'Super Lux' },
];
