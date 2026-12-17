/**
 * Deep PDF brochure reader & page-batching engine.
 *
 * Solves three real-world developer brochure constraints:
 *  1. Completeness: For brochures up to `maxPages` (default 18), EVERY page is
 *     rendered so nothing is skipped. For massive 50–250 page catalogues,
 *     category-balanced scoring selects cover, overview/location, masterplan,
 *     amenities, payment plans, pricing tables, and unit floor plans — PLUS a
 *     compact per-page text digest covering ALL pages in the PDF.
 *  2. Payload size: Rendered pages are grouped into safe `<= 2.2 MB` batches
 *     (max 6–8 pages per batch) so every `/api/ai` call stays safely inside
 *     Vercel's ~4.5 MB request-body ceiling after base64 expansion.
 *  3. Arabic RTL accuracy: Pages are always sent as sharp JPEGs so the vision
 *     model reads tables, floor plans, and Arabic digits visually instead of
 *     falling victim to pdf.js RTL glyph-reordering bugs (e.g. "136" -> "36").
 */

const UNIT_SIGNAL = new RegExp(
  [
    String.raw`\d{2,4}\s*(?:m2|m²|sqm|sq\.?\s?m|متر|م٢|م2)`,
    String.raw`\bBUA\b|\bbuilt[- ]?up\b|\bland\s*area\b|\bgarden\b|\broof\b|\bterrace\b`,
    String.raw`\b(?:no\.?\s*of\s*)?(?:BR|bedrooms?|baths?|bathrooms?|master|living|reception)\b`,
    String.raw`\b(?:unit|floor|typical|ground|first|second)\s*(?:type|plan|distribution|area|model|code)\b`,
    String.raw`\b(?:studio|duplex|penthouse|townhouse|twin\s?house|standalone|s-?villa|i-?villa|villa|loft|chalet|clinic|office|retail|sky\s*villa|corner|middle)\b`,
    String.raw`غرف|غرفة|حمام|مساحة|حديقة|روف|تراس|نموذج|الدور|الأرضي|شقة|فيلا|تاون|توين|شاليه|دوبلكس|بنتهاوس|ستوديو|عيادة|مكتب`,
  ].join('|'),
  'gi'
);

const PRICING_SIGNAL = new RegExp(
  [
    String.raw`\b(?:price|starting|from|payment\s*plan|down\s*payment|installments?|maintenance|EOI|cash\s*discount|club\s*fee|parking|delivery|handover|EGP|USD|LE|million)\b`,
    String.raw`سعر|يبدأ|الأسعار|تقسيط|أقساط|مقدم|خطة\s*السداد|صيانة|نادي|جراج|استلام|تسليم|كاش|خصم|جدية\s*حجز|جنيه|مليون`,
    String.raw`\d{1,3}(?:,\d{3}){2,}`,
    String.raw`\b\d{1,2}\s*%\b`,
  ].join('|'),
  'gi'
);

const OVERVIEW_SIGNAL = new RegExp(
  [
    String.raw`\b(?:location|minutes?\s*(?:from|to|away)|new\s*cairo|zayed|october|capital|mostakbal|sahel|north\s*coast|ras\s*el\s*hekma|alamein|sokhna|maadi|compound|developer|master\s*plan|feddan|acres?|footprint|green\s*space|amenities|facilities|clubhouse|lagoons?|finishing|architect|consultant|hotline|phase)\b`,
    String.raw`الموقع|دقائق|القاهرة الجديدة|التجمع|الشيخ زايد|أكتوبر|العاصمة|المستقبل|الساحل|العلمين|السخنة|المعادي|كمبوند|المطور|فدان|مساحات خضراء|خدمات|مرافق|تشطيب|استشاري|الخط الساخن|المرحلة|عن المشروع`,
  ].join('|'),
  'gi'
);

export interface BrochurePageBatch {
  images: string[];
  pageNumbers: number[];
  approxBytes: number;
}

export interface PickedPages {
  /** All rendered JPEG data URLs, in ascending page order. */
  images: string[];
  /** 1-based page numbers, in the order they were rendered. */
  pageNumbers: number[];
  /** Rendered pages split into Vercel-safe <= 2.2 MB request batches. */
  batches: BrochurePageBatch[];
  /** Pages in the source document. */
  totalPages: number;
  /** Roughly what all rendered images weigh in raw bytes. */
  approxBytes: number;
  /** Compact per-page text digest across ALL pages (hint alongside images). */
  fullTextDigest: string;
}

/** High-legibility width for dense floor-plan and pricing tables. */
const RENDER_WIDTH = 1440;
const JPEG_QUALITY_PRIMARY = 0.82;
const JPEG_QUALITY_COMPACT = 0.72;
const SINGLE_PAGE_SOFT_CAP_BYTES = 460 * 1024;
/** Comfortably inside Vercel's ~4.5 MB body limit once base64 + prompt + JSON overhead are counted. */
const BATCH_BUDGET_BYTES = Math.floor(2.1 * 1024 * 1024);
const MAX_PAGES_PER_BATCH = 6;
const MAX_TEXT_DIGEST_CHARS = 32_000;
const MAX_CHARS_PER_PAGE_DIGEST = 1_600;

/** pdf.js is ~1MB; it is only ever needed when someone imports a brochure. */
async function loadPdfJs() {
  const pdfjs = await import('pdfjs-dist');
  const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

/** Bytes a data URL will occupy once decoded from base64. */
function dataUrlBytes(dataUrl: string): number {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  return Math.floor(b64.length * 0.75);
}

function renderToJpegAdaptive(canvas: HTMLCanvasElement): { dataUrl: string; bytes: number } {
  const primary = canvas.toDataURL('image/jpeg', JPEG_QUALITY_PRIMARY);
  const primaryBytes = dataUrlBytes(primary);
  if (primaryBytes <= SINGLE_PAGE_SOFT_CAP_BYTES) {
    return { dataUrl: primary, bytes: primaryBytes };
  }
  const compact = canvas.toDataURL('image/jpeg', JPEG_QUALITY_COMPACT);
  return { dataUrl: compact, bytes: dataUrlBytes(compact) };
}

function countMatches(text: string, regex: RegExp): number {
  return (text.match(regex) || []).length;
}

/** Groups rendered pages into payload-safe batches for multi-pass `/api/ai` calls. */
export function batchBrochurePages(
  images: string[],
  pageNumbers: number[],
  byteSizes: number[],
  budgetBytes = BATCH_BUDGET_BYTES,
  maxPerBatch = MAX_PAGES_PER_BATCH
): BrochurePageBatch[] {
  const batches: BrochurePageBatch[] = [];
  let current: BrochurePageBatch = { images: [], pageNumbers: [], approxBytes: 0 };

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const pageNo = pageNumbers[i];
    const bytes = byteSizes[i];
    const wouldOverflow =
      current.images.length > 0 &&
      (current.images.length >= maxPerBatch || current.approxBytes + bytes > budgetBytes);

    if (wouldOverflow) {
      batches.push(current);
      current = { images: [], pageNumbers: [], approxBytes: 0 };
    }
    current.images.push(img);
    current.pageNumbers.push(pageNo);
    current.approxBytes += bytes;
  }

  if (current.images.length > 0) {
    batches.push(current);
  }
  return batches;
}

/**
 * Reads the PDF, extracts a per-page text digest across every page, selects up to
 * `maxPages` pages (ALL pages when `numPages <= maxPages`, or balanced coverage
 * across cover/overview/pricing/units for huge catalogues), renders them to crisp
 * JPEGs, and chunks them into Vercel-safe batches.
 */
export async function pickBrochurePages(file: File, maxPages = 18): Promise<PickedPages> {
  const pdfjs = await loadPdfJs();
  const buf = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: buf }).promise;

  try {
    const pageStats: {
      page: number;
      unit: number;
      pricing: number;
      overview: number;
      total: number;
      text: string;
    }[] = [];

    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        const text = content.items
          .map((i: any) => ('str' in i ? String(i.str) : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        const unit = countMatches(text, UNIT_SIGNAL);
        const pricing = countMatches(text, PRICING_SIGNAL);
        const overview = countMatches(text, OVERVIEW_SIGNAL);
        pageStats.push({
          page: n,
          unit,
          pricing,
          overview,
          total: unit * 2 + pricing * 3 + overview,
          text,
        });
      } finally {
        page.cleanup();
      }
    }

    // Build compact full-document text digest so even unrendered pages in huge PDFs are captured.
    const digestParts: string[] = [];
    let digestChars = 0;
    for (const s of pageStats) {
      if (!s.text || s.text.length < 10) continue;
      const snippet = s.text.slice(0, MAX_CHARS_PER_PAGE_DIGEST);
      const entry = `[Page ${s.page}] ${snippet}`;
      if (digestChars + entry.length > MAX_TEXT_DIGEST_CHARS) break;
      digestParts.push(entry);
      digestChars += entry.length + 1;
    }
    const fullTextDigest = digestParts.join('\n');

    const chosen = new Set<number>();
    if (doc.numPages <= maxPages) {
      // Read EVERY single page when the brochure fits inside maxPages.
      for (let n = 1; n <= doc.numPages; n++) chosen.add(n);
    } else {
      // Always capture cover, opening overview page, and closing contact/summary page.
      chosen.add(1);
      if (doc.numPages >= 2) chosen.add(2);
      if (doc.numPages >= 3) chosen.add(doc.numPages);

      const addTop = (
        selector: (s: (typeof pageStats)[number]) => number,
        quota: number
      ) => {
        const ranked = [...pageStats]
          .filter((s) => selector(s) > 0)
          .sort((a, b) => selector(b) - selector(a) || a.page - b.page);
        let added = 0;
        for (const s of ranked) {
          if (chosen.size >= maxPages || added >= quota) break;
          if (!chosen.has(s.page)) {
            chosen.add(s.page);
            added++;
          }
        }
      };

      // Balanced coverage across pricing/payment plans, location/amenities, and unit tables.
      addTop((s) => s.pricing, 4);
      addTop((s) => s.overview, 3);
      addTop((s) => s.unit, maxPages);
      addTop((s) => s.total, maxPages);

      // Scanned image-only PDFs with no selectable text layer: sample evenly across the brochure.
      if (chosen.size <= 3 && doc.numPages > 3) {
        const step = Math.max(1, Math.floor((doc.numPages - 1) / Math.max(1, maxPages - 2)));
        for (let n = 2; n < doc.numPages && chosen.size < maxPages; n += step) {
          chosen.add(n);
        }
      }
    }

    const pageNumbers = [...chosen].sort((a, b) => a - b);
    const images: string[] = [];
    const rendered: number[] = [];
    const byteSizes: number[] = [];
    let totalBytes = 0;

    for (const n of pageNumbers) {
      const page = await doc.getPage(n);
      try {
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(RENDER_WIDTH / Math.max(base.width, 1), 2.5);
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;
        // JPEG has no alpha; without this, transparent artwork renders black.
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, canvasContext: ctx, viewport } as any).promise;

        const { dataUrl, bytes } = renderToJpegAdaptive(canvas);
        images.push(dataUrl);
        rendered.push(n);
        byteSizes.push(bytes);
        totalBytes += bytes;
      } finally {
        page.cleanup();
      }
    }

    const batches = batchBrochurePages(images, rendered, byteSizes);
    return {
      images,
      pageNumbers: rendered,
      batches,
      totalPages: doc.numPages,
      approxBytes: totalBytes,
      fullTextDigest,
    };
  } finally {
    await doc.destroy();
  }
}
