/**
 * Per-task provider & resilient cross-provider failover routing.
 *
 * Different jobs want different models: chat wants fast and fluent, search wants
 * low-latency JSON, brochure import benefits from PDF/multi-image Vision.
 *
 *   AI_PROVIDER                 global default (gemini)
 *   AI_MODEL                    global default model
 *   AI_TASK_<TASK>_PROVIDER     per-task override — TASK = CHAT|SEARCH|DESCRIBE|BROCHURE|OCR
 *   AI_TASK_<TASK>_MODEL        per-task model override
 */
import { createGeminiProvider } from './gemini.js';
import { createOpenAICompatibleProvider, OPENAI_COMPATIBLE_PROVIDERS } from './openaiCompatible.js';
import { AIRequest, AITask, Provider, ProviderError } from './types.js';

const DEFAULT_PROVIDER = 'gemini';

/** Builds a provider by name. Throws if that provider isn't configured. */
export function buildProvider(name: string): Provider {
  const key = (name || '').toLowerCase().trim();
  if (key === 'gemini') return createGeminiProvider();
  if (OPENAI_COMPATIBLE_PROVIDERS.includes(key) || process.env.AI_BASE_URL) {
    return createOpenAICompatibleProvider(key);
  }
  throw new ProviderError(`Unknown AI provider "${name}"`, 500, false);
}

/** True when the request carries inline data that isn't an image (i.e. a PDF). */
export function needsPdfSupport(req: AIRequest): boolean {
  return req.contents.some((m) =>
    m.parts.some((p) => 'inlineData' in p && !p.inlineData.mimeType.startsWith('image/'))
  );
}

function envFor(task: AITask | undefined, suffix: 'PROVIDER' | 'MODEL'): string | undefined {
  if (!task) return undefined;
  return process.env[`AI_TASK_${task.toUpperCase()}_${suffix}`] || undefined;
}

export interface Resolved {
  provider: Provider;
  model: string;
  /** Set when we didn't use the first choice, so the response can say why. */
  note?: string;
}

/** Returns ordered list of unique configured providers to attempt before giving up. */
export function resolveCandidates(req: AIRequest): Resolved[] {
  const globalName = (process.env.AI_PROVIDER || DEFAULT_PROVIDER).toLowerCase().trim();
  const wantedName = (envFor(req.task, 'PROVIDER') || globalName).toLowerCase().trim();
  const wantedModel = req.model || envFor(req.task, 'MODEL') || undefined;

  const attemptNames: string[] = [];
  const pushUnique = (name?: string) => {
    const clean = (name || '').toLowerCase().trim();
    if (clean && !attemptNames.includes(clean)) attemptNames.push(clean);
  };

  pushUnique(wantedName);
  pushUnique(globalName);
  pushUnique(DEFAULT_PROVIDER);
  // Standby cross-provider failover whenever additional vendor keys are configured
  for (const standby of ['groq', 'openrouter', 'openai', 'together', 'nvidia']) {
    pushUnique(standby);
  }

  const pdfNeeded = needsPdfSupport(req);
  const resolved: Resolved[] = [];
  const errors: string[] = [];
  let skipReason = '';

  for (const name of attemptNames) {
    const isWanted = name === wantedName;
    let provider: Provider;
    try {
      provider = buildProvider(name);
    } catch (err: any) {
      const why = err?.message || 'not configured';
      errors.push(`${name}: ${why}`);
      if (isWanted && !skipReason) skipReason = `${name} is not configured`;
      continue;
    }

    if (pdfNeeded && !provider.supportsPdf) {
      errors.push(`${name}: cannot accept PDF input`);
      if (isWanted && !skipReason) skipReason = `${name} cannot accept PDF input`;
      continue;
    }

    const isPrimaryChoice = resolved.length === 0 && isWanted && !skipReason;
    const model = isWanted && wantedModel ? wantedModel : provider.defaultModel;
    resolved.push({
      provider,
      model,
      note: isPrimaryChoice ? undefined : skipReason ? `${skipReason} — routed to ${name}` : `standby failover -> ${name}`,
    });
  }

  if (resolved.length === 0) {
    throw new ProviderError(
      pdfNeeded
        ? `No configured provider can accept PDF input. Set GEMINI_API_KEY. Tried — ${errors.join('; ')}`
        : `No AI provider is configured. Tried — ${errors.join('; ')}`,
      500,
      false
    );
  }

  return resolved;
}

/** Backwards-compatible primary resolver returning the highest-priority valid provider+model. */
export function resolve(req: AIRequest): Resolved {
  return resolveCandidates(req)[0];
}
