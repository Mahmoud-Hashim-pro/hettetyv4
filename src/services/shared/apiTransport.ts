/**
 * HETTETY Shared API Transport Helper
 * Centralizes Firebase/Neon bearer token resolution, browser HTTP fetch checks,
 * JSON error parsing, and test/SSR dynamic control-plane dispatch without static
 * imports of server handlers into browser bundles.
 */

import { auth } from '../../firebase';

export interface AuthContext {
  uid: string;
  token: string;
}

export function isBrowserHttpRuntime(): boolean {
  return (
    typeof fetch !== 'undefined' &&
    typeof window !== 'undefined' &&
    Boolean(window.location?.origin) &&
    process.env.NODE_ENV !== 'test'
  );
}

export function isTestOrSsrRuntime(): boolean {
  return typeof window === 'undefined' || process.env.NODE_ENV === 'test';
}

export async function resolveAuthContext(fallbackUid?: string): Promise<AuthContext> {
  const testUid = process.env.NODE_ENV === 'test' ? fallbackUid || '' : '';
  const uid = auth?.currentUser?.uid || testUid;
  let token = '';

  if (auth?.currentUser) {
    try {
      token = await auth.currentUser.getIdToken();
    } catch (err) {
      console.debug('Failed to acquire auth ID token:', err);
    }
  }

  if (!token && process.env.NODE_ENV === 'test') {
    token = uid;
  }

  return { uid, token };
}

export async function postJsonWithAuth<T = any>(
  url: string,
  payload: unknown,
  options: {
    token?: string;
    extraHeaders?: Record<string, string>;
    errorPrefix?: string;
  } = {}
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.extraHeaders || {}),
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    const message = err?.error || res.statusText;
    throw new Error(options.errorPrefix ? `${options.errorPrefix}: ${message}` : message);
  }

  return res.json() as Promise<T>;
}

export interface TestApiDispatchRequest {
  method: 'GET' | 'POST';
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Record<string, any>;
}

export async function dispatchTestApiModule<T = any>(
  relativeModulePath: string,
  req: TestApiDispatchRequest
): Promise<{ statusCode: number; data: T | null }> {
  const mod = await import(/* @vite-ignore */ relativeModulePath);
  const handler = mod?.default;
  if (typeof handler !== 'function') {
    throw new Error(`TEST_HANDLER_UNAVAILABLE: Module ${relativeModulePath} does not export default handler.`);
  }

  let jsonRes: T | null = null;
  let statusCode = 200;
  const mockRes = {
    status: (code: number) => {
      statusCode = code;
      return {
        json: (d: T) => {
          jsonRes = d;
        },
        end: () => {},
      };
    },
    json: (d: T) => {
      jsonRes = d;
    },
    end: () => {},
  };

  await handler(req, mockRes);
  return { statusCode, data: jsonRes };
}
