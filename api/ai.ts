/**
 * GET /api/ai?health=1 — live advisor health & configuration probe.
 * POST /api/ai — the app's single AI entry point with multi-key rotation,
 *   model fallback, and automatic cross-provider failover (Gemini <-> Groq).
 */
import type { AdvisorHealthStatus } from '../src/core/domain/entities.js';
import { resolveFileUrls } from './_lib/fetchFile.js';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_FALLBACK_MODEL,
  GEMINI_STANDBY_MODELS,
  getGeminiApiKeys,
} from './_lib/gemini.js';
import { resolveCandidates, buildProvider } from './_lib/router.js';
import { AI_TASKS, AIRequest, Message, ProviderError, isTransientStatus } from './_lib/types.js';
import {
  checkDistributedRateLimit,
  acquireConcurrencySlot,
  releaseConcurrencySlot,
  sanitizeClientIdentifier,
  getActiveRateLimiterBackend,
} from './_lib/rateLimiter.js';
import {
  verifyAuthHeader,
  verifyFirebaseIdTokenLightweight,
  getQueryParams,
} from './_lib/auth.js';

const MAX_BODY_CHARS = 4_000_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fast single retry on transient provider failures before moving down the fallback chain. */
async function withRetry<T>(fn: () => Promise<T>, retries = 1, baseDelayMs = 350): Promise<T> {
  let lastErr: any;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const status = err?.status ?? 0;
      if (!isTransientStatus(status) || attempt === retries) throw err;
      await sleep(baseDelayMs * Math.pow(2, attempt));
    }
  }
  throw lastErr;
}

function shouldTryNextModelOrProvider(status: number): boolean {
  return isTransientStatus(status) || status === 404 || status === 402 || status === 403 || status === 415;
}

/** Rejects malformed bodies before they reach a paid provider. */
function validate(body: any): AIRequest {
  if (!body || typeof body !== 'object') throw new ProviderError('Body must be a JSON object', 400);
  const contents = body.contents;
  if (!Array.isArray(contents) || contents.length === 0) {
    throw new ProviderError('`contents` must be a non-empty array', 400);
  }
  for (const m of contents as Message[]) {
    if (!m || (m.role !== 'user' && m.role !== 'model')) {
      throw new ProviderError('Each message needs role "user" or "model"', 400);
    }
    if (!Array.isArray(m.parts) || m.parts.length === 0) {
      throw new ProviderError('Each message needs a non-empty `parts` array', 400);
    }
    for (const part of m.parts) {
      if (part && 'fileUrl' in part && typeof (part as any).fileUrl?.url !== 'string') {
        throw new ProviderError('`fileUrl` needs a `url` string', 400);
      }
    }
  }
  if (body.responseMimeType && body.responseMimeType !== 'text/plain' && body.responseMimeType !== 'application/json') {
    throw new ProviderError('`responseMimeType` must be text/plain or application/json', 400);
  }
  if (body.task && !AI_TASKS.includes(body.task)) {
    throw new ProviderError(`Unknown task "${body.task}"`, 400);
  }
  return {
    task: body.task,
    contents,
    systemInstruction: typeof body.systemInstruction === 'string' ? body.systemInstruction : undefined,
    responseMimeType: body.responseMimeType,
    responseSchema: body.responseSchema,
    model: typeof body.model === 'string' ? body.model : undefined,
  };
}

/** Computes a safe, secret-free diagnostic snapshot for GET /api/ai?health=1 */
export function buildAdvisorHealthStatus(): AdvisorHealthStatus {
  const start = Date.now();
  const providerName = (process.env.AI_PROVIDER || 'gemini').toLowerCase().trim();
  const rateLimiterBackend = getActiveRateLimiterBackend();
  const timestamp = new Date().toISOString();

  let hasApiKey = false;
  let model = process.env.AI_MODEL || (providerName === 'gemini' ? DEFAULT_GEMINI_MODEL : '');
  let fallbackModel: string | undefined =
    process.env.AI_FALLBACK_MODEL ||
    (providerName === 'gemini' && model !== DEFAULT_GEMINI_FALLBACK_MODEL
      ? DEFAULT_GEMINI_FALLBACK_MODEL
      : undefined);
  let providerErrorMsg = '';

  const standbyProviders: string[] = [];
  for (const cand of ['gemini', 'groq', 'openrouter', 'openai']) {
    if (cand === providerName) continue;
    try {
      const p = buildProvider(cand);
      standbyProviders.push(`${cand}/${p.defaultModel}`);
    } catch {
      // standby not configured
    }
  }

  try {
    const provider = buildProvider(providerName);
    hasApiKey = true;
    model = provider.defaultModel || model;
    fallbackModel = provider.fallbackModel;
  } catch (err: any) {
    // Even if primary provider key isn't set, check if a standby provider (e.g. groq) IS ready!
    if (standbyProviders.length > 0) {
      hasApiKey = true;
    } else {
      hasApiKey = false;
      providerErrorMsg = err?.message || 'AI provider API key is missing';
    }
  }

  const geminiKeyCount = providerName === 'gemini' ? getGeminiApiKeys().length : 0;
  const rateLimiterHealthy =
    process.env.NODE_ENV !== 'production' || rateLimiterBackend !== 'memory';
  const healthy = hasApiKey && rateLimiterHealthy;

  const diagnosticParts: string[] = [];
  if (!hasApiKey) {
    diagnosticParts.push(providerErrorMsg || `Missing API key for provider "${providerName}".`);
  }
  if (!rateLimiterHealthy) {
    diagnosticParts.push(
      'Production rate limiter has no distributed backend; configure Neon DATABASE_URL or REDIS_URL.'
    );
  }
  if (diagnosticParts.length === 0) {
    const keyInfo = geminiKeyCount > 1 ? `, ${geminiKeyCount} keys` : '';
    const standbyInfo = standbyProviders.length ? `; standby: ${standbyProviders.join(', ')}` : '';
    diagnosticParts.push(
      `Ready on ${providerName} (${model}${keyInfo}${fallbackModel ? `, fallback: ${fallbackModel}` : ''}${standbyInfo}) with ${rateLimiterBackend} rate limiter.`
    );
  }

  return {
    healthy,
    provider: providerName,
    model: model || 'unconfigured',
    fallbackModel,
    rateLimiterBackend,
    hasApiKey,
    latencyMs: Math.max(1, Date.now() - start),
    timestamp,
    diagnostics: diagnosticParts.join(' '),
  };
}

export default async function handler(req: any, res: any) {
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method === 'GET') {
    const query = getQueryParams(req);
    if (query.health === '1' || query.health === 'true' || query.action === 'health') {
      const status = buildAdvisorHealthStatus();
      return res.status(200).json(status);
    }
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed. Use POST or GET /api/ai?health=1.' });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const rawIp =
    (req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip'])) ||
    req.socket?.remoteAddress ||
    '127.0.0.1';
  const ip = sanitizeClientIdentifier(Array.isArray(rawIp) ? rawIp[0] : String(rawIp));

  let userId: string | undefined = undefined;
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  if (authHeader && String(authHeader).startsWith('Bearer ')) {
    const idToken = String(authHeader).slice(7).trim();

    const verifiedNeon = verifyAuthHeader(req);
    if (verifiedNeon) {
      userId = verifiedNeon.uid;
    } else if (
      process.env.NODE_ENV === 'test' &&
      (idToken.startsWith('test_') || idToken.startsWith('mock_') || idToken.length < 50)
    ) {
      userId = idToken;
    } else {
      const fbUser = await verifyFirebaseIdTokenLightweight(idToken);
      if (fbUser) {
        userId = fbUser.uid;
      } else {
        return res.status(401).json({
          error: 'Unauthorized: Invalid or expired auth token.',
          transient: false,
        });
      }
    }
  } else if (process.env.NODE_ENV === 'test' && req.headers?.['x-user-id']) {
    userId = String(req.headers['x-user-id']);
  }

  if (!acquireConcurrencySlot(ip, 5)) {
    return res.status(429).json({
      error: 'Too many concurrent AI requests. Please wait a moment before trying again.',
      transient: true,
    });
  }

  try {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    if (raw.length > MAX_BODY_CHARS) {
      return res.status(413).json({ error: 'Request too large' });
    }
    const parsed = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body;

    const rateLimit = await checkDistributedRateLimit({
      ip,
      userId,
      task: parsed?.task,
    });
    if (!rateLimit.allowed) {
      res.setHeader('Retry-After', String(rateLimit.retryAfterSeconds));
      return res.status(429).json({
        error: rateLimit.reason
          ? `Rate limit exceeded: ${rateLimit.reason}`
          : 'Too many AI requests. Please wait a moment before trying again.',
        transient: true,
      });
    }

    const aiReq = validate(parsed);
    aiReq.contents = await resolveFileUrls(aiReq.contents, userId);

    const candidates = resolveCandidates(aiReq);

    let text: string | null = null;
    let usedProvider = candidates[0].provider.name;
    let usedModel = candidates[0].model;
    let usedNote = candidates[0].note;
    let lastError: any = null;

    outer: for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const { provider, model: primary, note } = candidates[cIdx];
      const modelQueue = [primary];
      if (provider.fallbackModel && !modelQueue.includes(provider.fallbackModel)) {
        modelQueue.push(provider.fallbackModel);
      }
      if (provider.name === 'gemini') {
        for (const extra of GEMINI_STANDBY_MODELS) {
          if (!modelQueue.includes(extra)) modelQueue.push(extra);
        }
      }

      for (let mIdx = 0; mIdx < modelQueue.length; mIdx++) {
        const modelId = modelQueue[mIdx];
        try {
          text = await withRetry(() => provider.generate(aiReq, modelId), mIdx === 0 ? 1 : 0);
          usedProvider = provider.name;
          usedModel = modelId;
          usedNote =
            note ||
            (mIdx > 0 ? `fallback model -> ${modelId}` : undefined);
          break outer;
        } catch (err: any) {
          lastError = err;
          const status = err?.status ?? 0;
          console.warn(`[api/ai] attempt failed (${provider.name}/${modelId}, HTTP ${status}):`, err?.message);
          if (!shouldTryNextModelOrProvider(status)) {
            throw err;
          }
        }
      }
    }

    if (text === null) {
      throw lastError || new ProviderError('All AI providers failed', 502, true);
    }

    return res.status(200).json({
      text,
      provider: usedProvider,
      model: usedModel,
      task: aiReq.task,
      note: usedNote,
    });
  } catch (err: any) {
    const status = err instanceof ProviderError ? err.status : 500;
    const transient = err instanceof ProviderError ? err.transient : isTransientStatus(status);
    console.error('[api/ai]', status, err?.message);
    return res.status(status).json({
      error: err?.message || 'AI request failed',
      transient,
    });
  } finally {
    releaseConcurrencySlot(ip);
  }
}
