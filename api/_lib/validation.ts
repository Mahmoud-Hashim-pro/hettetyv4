/**
 * HETTETY v4 — Shared Backend Input Validation Helpers
 */

export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export function isValidEmail(email: string): boolean {
  return typeof email === 'string' && EMAIL_REGEX.test(email) && email.length <= 254;
}

/**
 * Validates that a non-empty URL uses strictly `http:` or `https:` protocol.
 * Returns normalized URL string (capped at maxLen) or null if invalid.
 */
export function validateHttpUrl(raw: unknown, maxLen = 500): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.href.slice(0, maxLen);
  } catch {
    return null;
  }
}

/**
 * Safely parses `req.body`, distinguishing malformed JSON syntax errors (HTTP 400)
 * from empty bodies (`{}`).
 */
export type JsonBodyParseResult =
  | { ok: true; data: Record<string, any>; error?: string }
  | { ok: false; data?: Record<string, any>; error: string };

export function parseJsonBodyStrict(
  req: any
): JsonBodyParseResult {
  const raw = req?.body;
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, data: {} };
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'Request body must be a JSON object.' };
      }
      return { ok: true, data: parsed };
    } catch {
      return { ok: false, error: 'Malformed JSON request body.' };
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, data: raw };
  }
  return { ok: false, error: 'Request body must be a JSON object.' };
}
