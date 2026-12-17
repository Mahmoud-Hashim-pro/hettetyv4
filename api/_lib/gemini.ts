/**
 * Google Gemini provider — talks to the Generative Language REST API directly
 * so the serverless function needs no vendor SDK.
 *
 * Updated for late-2026 active Gemini models (replacing shut-down gemini-2.0-flash
 * and deprecated gemini-2.5-flash) with automatic multi-key project failover.
 */
import { AIRequest, Provider, ProviderError } from './types.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_REQUEST_TIMEOUT_MS = 22_000;
const HEAVY_REQUEST_TIMEOUT_MS = 48_000;

export const DEFAULT_GEMINI_MODEL = 'gemini-3-flash-preview';
export const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_STANDBY_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-4-hydrogen',
] as const;

/** Collects all unique non-empty Gemini API keys across primary and backup env vars. */
export function getGeminiApiKeys(): string[] {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEYS,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.VITE_GEMINI_API_KEY,
  ];
  const keys = new Set<string>();
  for (const raw of candidates) {
    if (!raw) continue;
    for (const part of raw.split(/[\s,;]+/)) {
      const cleaned = part.trim();
      if (cleaned) keys.add(cleaned);
    }
  }
  return Array.from(keys);
}

/**
 * Gemini 3 Flash / 3.1 / 4 generation models turn deep thinking on by default,
 * which can push brochure & real-estate JSON calls past serverless timeouts.
 * Passing `thinkingLevel: 'minimal'` cuts latency dramatically on models that support it,
 * while 3.5-flash-lite / flash-lite-latest reject thinkingConfig with 400.
 */
function supportsThinkingLevel(model: string): boolean {
  const m = model.toLowerCase();
  if (m.includes('lite')) return false;
  return (
    m.startsWith('gemini-3-flash') ||
    m.startsWith('gemini-3.1') ||
    m.startsWith('gemini-3.6') ||
    m.startsWith('gemini-3.7') ||
    m.startsWith('gemini-3.8') ||
    m.startsWith('gemini-4-')
  );
}

function shouldRotateKeyOnStatus(status: number): boolean {
  return status === 429 || status === 403 || status === 502 || status === 503 || status === 504;
}

export function createGeminiProvider(): Provider {
  const apiKeys = getGeminiApiKeys();
  if (!apiKeys.length) {
    throw new ProviderError('GEMINI_API_KEY is not configured on the server', 500, false);
  }

  const activeGlobalProvider = (process.env.AI_PROVIDER || 'gemini').toLowerCase().trim();
  const isGlobalPrimary = activeGlobalProvider === 'gemini';
  const defaultModel = (isGlobalPrimary ? process.env.AI_MODEL : '') || DEFAULT_GEMINI_MODEL;
  const fallbackModel =
    isGlobalPrimary && process.env.AI_FALLBACK_MODEL !== undefined
      ? process.env.AI_FALLBACK_MODEL || undefined
      : defaultModel !== DEFAULT_GEMINI_FALLBACK_MODEL
        ? DEFAULT_GEMINI_FALLBACK_MODEL
        : GEMINI_STANDBY_MODELS[0];

  return {
    name: 'gemini',
    supportsPdf: true, // Gemini accepts PDFs and 10+ brochure images inline
    defaultModel,
    fallbackModel,

    async generate(req: AIRequest, model: string): Promise<string> {
      const timeoutMs =
        req.task === 'brochure' || req.task === 'ocr'
          ? HEAVY_REQUEST_TIMEOUT_MS
          : DEFAULT_REQUEST_TIMEOUT_MS;

      const buildBody = (allowThinkingConfig: boolean): Record<string, unknown> => {
        const body: Record<string, unknown> = {
          contents: req.contents.map((m) => ({ role: m.role, parts: m.parts })),
        };
        if (req.systemInstruction) {
          body.systemInstruction = { parts: [{ text: req.systemInstruction }] };
        }
        const generationConfig: Record<string, unknown> = {};
        if (req.responseMimeType) generationConfig.responseMimeType = req.responseMimeType;
        if (req.responseSchema) generationConfig.responseSchema = req.responseSchema;
        if (req.task === 'brochure' || req.task === 'ocr') {
          generationConfig.temperature = 0.1;
          generationConfig.maxOutputTokens = 8192;
        }
        if (allowThinkingConfig && supportsThinkingLevel(model)) {
          generationConfig.thinkingConfig = {
            thinkingLevel: req.task === 'brochure' ? 'low' : 'minimal',
          };
        }
        if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
        return body;
      };

      let lastError: ProviderError | null = null;
      const bodyJson = JSON.stringify(buildBody(true));

      for (let idx = 0; idx < apiKeys.length; idx++) {
        const apiKey = apiKeys[idx];
        let res: Response;
        try {
          res = await fetch(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: bodyJson,
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err: any) {
          const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
          lastError = isTimeout
            ? new ProviderError(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s`, 504, true)
            : new ProviderError(`Gemini network error: ${err?.message || 'fetch failed'}`, 502, true);
          if (idx < apiKeys.length - 1) continue;
          throw lastError;
        }

        // If a model rejects thinkingConfig with 400 INVALID_ARGUMENT, retry once cleanly without it.
        if (res.status === 400 && supportsThinkingLevel(model)) {
          const detail400 = await res.text().catch(() => '');
          if (/thinking/i.test(detail400)) {
            res = await fetch(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
              body: JSON.stringify(buildBody(false)),
              signal: AbortSignal.timeout(timeoutMs),
            });
          } else {
            throw new ProviderError(`Gemini 400: ${detail400.slice(0, 400)}`, 400, false);
          }
        }

        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          lastError = new ProviderError(`Gemini ${res.status}: ${detail.slice(0, 400)}`, res.status);
          if (idx < apiKeys.length - 1 && shouldRotateKeyOnStatus(res.status)) {
            continue;
          }
          throw lastError;
        }

        const json: any = await res.json();
        const cand = json?.candidates?.[0];
        if (!cand) {
          const reason = json?.promptFeedback?.blockReason;
          throw new ProviderError(reason ? `Gemini blocked the prompt (${reason})` : 'Gemini returned no candidates', 502);
        }
        return (cand.content?.parts || [])
          .map((p: any) => p?.text || '')
          .join('')
          .trim();
      }

      throw lastError ?? new ProviderError('Gemini request failed', 502, true);
    },
  };
}
