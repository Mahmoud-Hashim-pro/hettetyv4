/**
 * OpenAI-compatible provider.
 *
 * One adapter covers Groq, OpenRouter, NVIDIA NIM, Together, OpenAI,
 * local vLLM/Ollama — anything exposing POST /v1/chat/completions.
 */
import { AIRequest, Message, Part, Provider, ProviderError } from './types.js';

const DEFAULT_TIMEOUT_MS = 25_000;
const HEAVY_TIMEOUT_MS = 38_000;

interface PresetConfig {
  baseUrl: string;
  keyEnv: string;
  model: string;
  fallbackModel?: string;
  maxImagesPerRequest?: number;
}

/** Updated active production presets (late-2026). */
const PRESETS: Record<string, PresetConfig> = {
  nvidia: {
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    keyEnv: 'NVIDIA_API_KEY',
    model: 'meta/llama-3.1-70b-instruct',
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    model: 'google/gemini-3-flash-preview',
    fallbackModel: 'google/gemini-3.5-flash-lite',
  },
  together: {
    baseUrl: 'https://api.together.xyz/v1',
    keyEnv: 'TOGETHER_API_KEY',
    model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    // Empirically verified on Groq LPU: supports chat, Arabic/English, JSON mode & up to 3 images.
    model: 'qwen/qwen3.8-27b',
    fallbackModel: 'openai/gpt-oss-20b',
    maxImagesPerRequest: 3,
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    model: 'gpt-4o-mini',
  },
};

/** Checks if an OpenAI-compatible model supports image inputs cleanly. */
function isTextOnlyModel(model: string): boolean {
  const m = model.toLowerCase();
  return m.startsWith('openai/gpt-oss-') || m === 'allam-2-7b';
}

/** Our neutral parts -> OpenAI content blocks (text + inline images as data URIs). */
function toOpenAIContent(
  parts: Part[],
  maxImages?: number,
  stripImages = false
): string | any[] {
  const onlyText = parts.every((p) => 'text' in p);
  if (onlyText || stripImages) {
    return parts.map((p) => ('text' in p ? p.text : '')).filter(Boolean).join('\n');
  }

  const out: any[] = [];
  let imageCount = 0;

  for (const p of parts) {
    if ('text' in p) {
      out.push({ type: 'text', text: p.text });
      continue;
    }
    if (!('inlineData' in p)) {
      throw new ProviderError('Unresolved file reference reached the provider', 500, false);
    }
    const { mimeType, data } = p.inlineData;
    if (!mimeType.startsWith('image/')) {
      throw new ProviderError(
        `This provider only accepts images inline, got "${mimeType}". Use AI_PROVIDER=gemini for PDF input.`,
        415
      );
    }
    if (typeof maxImages === 'number' && imageCount >= maxImages) {
      // Groq vision caps at 3 images per message — keep text + first N high-signal pages
      continue;
    }
    imageCount += 1;
    out.push({ type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } });
  }

  return out;
}

function toOpenAIMessages(
  contents: Message[],
  systemInstruction: string | undefined,
  model: string,
  maxImages?: number
) {
  const textOnly = isTextOnlyModel(model);
  const msgs: any[] = [];
  if (systemInstruction) msgs.push({ role: 'system', content: systemInstruction });
  for (const m of contents) {
    msgs.push({
      role: m.role === 'model' ? 'assistant' : 'user',
      content: toOpenAIContent(m.parts, maxImages, textOnly),
    });
  }
  return msgs;
}

/** Removes internal reasoning tags like <think>...</think> if emitted by reasoning models. */
function cleanModelOutput(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

export function createOpenAICompatibleProvider(providerName: string): Provider {
  const preset = PRESETS[providerName];
  const baseUrl = (process.env.AI_BASE_URL || preset?.baseUrl || '').replace(/\/$/, '');
  const apiKey = process.env.AI_API_KEY || (preset ? process.env[preset.keyEnv] : '') || '';

  if (!baseUrl) throw new ProviderError(`AI_BASE_URL is required for provider "${providerName}"`, 500, false);
  if (!apiKey) {
    throw new ProviderError(
      `No API key for "${providerName}" — set ${preset ? preset.keyEnv : 'AI_API_KEY'} on the server`,
      500,
      false
    );
  }

  const activeGlobalProvider = (process.env.AI_PROVIDER || 'gemini').toLowerCase().trim();
  const isGlobalPrimary = activeGlobalProvider === providerName.toLowerCase().trim();
  const defaultModel = (isGlobalPrimary ? process.env.AI_MODEL : '') || preset?.model || '';
  const fallbackModel =
    isGlobalPrimary && process.env.AI_FALLBACK_MODEL !== undefined
      ? process.env.AI_FALLBACK_MODEL || undefined
      : preset?.fallbackModel;

  return {
    name: providerName,
    supportsPdf: false,
    defaultModel,
    fallbackModel,

    async generate(req: AIRequest, model: string): Promise<string> {
      if (!model) throw new ProviderError('No model configured — set AI_MODEL on the server', 500, false);

      const hasImages = req.contents.some((m) =>
        m.parts.some((p) => 'inlineData' in p && p.inlineData.mimeType.startsWith('image/'))
      );
      if (hasImages && isTextOnlyModel(model)) {
        throw new ProviderError(
          `Model "${model}" on "${providerName}" does not accept image inputs.`,
          415,
          false
        );
      }

      const timeoutMs =
        req.task === 'brochure' || req.task === 'ocr' ? HEAVY_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;

      const body: Record<string, unknown> = {
        model,
        messages: toOpenAIMessages(
          req.contents,
          req.systemInstruction,
          model,
          preset?.maxImagesPerRequest
        ),
        temperature: req.responseMimeType === 'application/json' ? 0.2 : 0.7,
      };
      if (req.responseMimeType === 'application/json') {
        body.response_format = req.responseSchema
          ? { type: 'json_schema', json_schema: { name: 'response', schema: req.responseSchema, strict: false } }
          : { type: 'json_object' };
      }

      let res: Response;
      try {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err: any) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw new ProviderError(`${providerName} request timed out after ${Math.round(timeoutMs / 1000)}s`, 504, true);
        }
        throw new ProviderError(`${providerName} network error: ${err?.message || 'fetch failed'}`, 502, true);
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new ProviderError(`${providerName} ${res.status}: ${detail.slice(0, 400)}`, res.status);
      }

      const json: any = await res.json();
      const text = json?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new ProviderError(`${providerName} returned no message content`, 502);
      return cleanModelOutput(text);
    },
  };
}

export const OPENAI_COMPATIBLE_PROVIDERS = Object.keys(PRESETS);
