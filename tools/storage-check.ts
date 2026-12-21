import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { createObjectStorage } from '../src/services/storage/index.js';

/**
 * Checks the real file storage with the credentials in the environment (`npm run storage:check`).
 * It stores a tiny test file, finds it, downloads it through a signed link, proves that the same address
 * without the signature is refused, then deletes it. It touches only keys under `healthcheck/`.
 *
 * It cannot see whether the bucket has a public address switched on (an r2.dev address or a custom domain).
 * That is a setting in the Cloudflare dashboard (R2, the bucket, Settings, Public access) and must stay off.
 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==',
  'base64',
);

async function main(): Promise<number> {
  loadDotEnv();
  const env = getEnv();
  if (env.STORAGE_PROVIDER !== 'r2') {
    console.error(
      'STORAGE_PROVIDER is "fake". Set STORAGE_PROVIDER=r2 and the R2_* values to check Cloudflare R2.',
    );
    return 1;
  }
  const storage = createObjectStorage(env);
  const key = `healthcheck/${randomUUID()}.png`;
  let failures = 0;
  const step = async (name: string, run: () => Promise<boolean | string>): Promise<void> => {
    try {
      const result = await run();
      const ok = result === true || typeof result === 'string';
      console.info(
        `${ok ? 'PASS' : 'FAIL'}  ${name}${typeof result === 'string' ? ` (${result})` : ''}`,
      );
      if (!ok) failures += 1;
    } catch (error) {
      failures += 1;
      const cause =
        error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
      console.error(
        `FAIL  ${name}: ${error instanceof Error ? error.message : String(error)} ${cause}`.trim(),
      );
    }
  };

  await step('store a file', async () => {
    await storage.put({ key, body: PNG_1X1, contentType: 'image/png' });
    return true;
  });
  await step('find the file', () => storage.exists(key));
  let url = '';
  await step('create a signed link', async () => {
    url = await storage.getSignedUrl(key, { ttlSeconds: 60 });
    return new URL(url).searchParams.has('X-Amz-Signature');
  });
  await step('download through the signed link', async () => {
    const res = await fetch(url);
    const body = Buffer.from(await res.arrayBuffer());
    if (res.status !== 200 || !body.equals(PNG_1X1)) return false;
    return `content-type ${res.headers.get('content-type') ?? 'none'}`;
  });
  await step('refuse the same address without the signature', async () => {
    const bare = new URL(url);
    bare.search = '';
    const res = await fetch(bare);
    return res.status === 401 || res.status === 403 ? `HTTP ${String(res.status)}` : false;
  });
  await step('delete the file', async () => {
    await storage.delete(key);
    return !(await storage.exists(key));
  });

  console.info(
    failures === 0
      ? 'Storage works. Also check in the Cloudflare dashboard that public access of the bucket is off.'
      : `${String(failures)} check(s) failed.`,
  );
  return failures === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error('storage-check failed', error);
      process.exit(1);
    },
  );
}
