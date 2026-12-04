/**
 * HETTETY v4 — Optional Dynamic Redis Client Loader
 * Avoids static or Vite-intercepted imports of `redis` when REDIS_URL is absent
 * or running in test/serverless environments without the optional `redis` package.
 */

const dynamicImport = new Function('pkg', 'return import(pkg)') as (pkg: string) => Promise<any>;

export async function createConnectedRedisClient(redisUrl?: string): Promise<any> {
  const url = String(redisUrl || process.env.REDIS_URL || '').trim();
  if (!url || url.startsWith('mock://')) {
    throw new Error('CONFIGURATION_ERROR: REDIS_URL is not configured.');
  }

  let redisModule: any;
  try {
    redisModule = await dynamicImport('redis');
  } catch (err: any) {
    throw new Error(
      `REDIS_CLIENT_UNAVAILABLE: Optional 'redis' driver failed to load (${err?.message || 'not installed'}).`
    );
  }

  const createClient = redisModule?.createClient || redisModule?.default?.createClient;
  if (typeof createClient !== 'function') {
    throw new Error('REDIS_CLIENT_UNAVAILABLE: Invalid redis module export.');
  }

  const client = createClient({ url });
  await client.connect();
  return client;
}
