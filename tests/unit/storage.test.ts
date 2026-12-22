import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NoopMalwareScanner } from '../../src/services/malware-scan.js';
import { FakeObjectStorage } from '../../src/services/storage/fake-storage.js';
import { createObjectStorage } from '../../src/services/storage/index.js';
import { assertSafeKey, StorageError } from '../../src/services/storage/object-storage.js';
import { R2ObjectStorage } from '../../src/services/storage/r2-storage.js';
import { fixedClock } from '../../src/utils/date.js';

const BAD_KEYS = [
  '',
  '../secret',
  'a/../b',
  '/absolute',
  'a//b',
  'a b',
  'a\\b',
  'a?b',
  'kyc/\u0000',
  '.hidden',
];
const GOOD_KEYS = [
  'kyc/507f1f77bcf86cd799439011/6f1c0e9a-1111-4222-8333-444455556666.jpg',
  'a.png',
  'healthcheck/x-1_2.webp',
];

describe('storage keys', () => {
  it.each(BAD_KEYS)('refuses the key %j', (key) => {
    expect(() => assertSafeKey(key)).toThrow(StorageError);
  });

  it.each(GOOD_KEYS)('accepts the key %s', (key) => {
    expect(() => assertSafeKey(key)).not.toThrow();
  });

  it('refuses a key that is too long', () => {
    expect(() => assertSafeKey('a'.repeat(256))).toThrow(StorageError);
    expect(() => assertSafeKey('a'.repeat(255))).not.toThrow();
  });
});

describe('FakeObjectStorage', () => {
  const clock = fixedClock('2030-01-01T00:00:00Z');

  it('stores, finds and deletes files', async () => {
    const storage = new FakeObjectStorage({ clock });
    await storage.put({ key: 'kyc/a.png', body: Buffer.from('hello'), contentType: 'image/png' });
    expect(await storage.exists('kyc/a.png')).toBe(true);
    expect(storage.read('kyc/a.png')?.body.toString()).toBe('hello');
    expect(storage.read('kyc/a.png')?.contentType).toBe('image/png');
    await storage.delete('kyc/a.png');
    expect(await storage.exists('kyc/a.png')).toBe(false);
  });

  it('keeps its own copy of what it was given', async () => {
    const storage = new FakeObjectStorage();
    const body = Buffer.from('abc');
    await storage.put({ key: 'a.png', body, contentType: 'image/png' });
    body.fill(0);
    expect(storage.read('a.png')?.body.toString()).toBe('abc');
  });

  it('does not fail when deleting a file that is not there', async () => {
    await expect(new FakeObjectStorage().delete('missing.png')).resolves.toBeUndefined();
  });

  it('makes links that expire after the lifetime asked for, and differ per file', async () => {
    const storage = new FakeObjectStorage({ clock, signedUrlTtlSeconds: 300 });
    const a = new URL(await storage.getSignedUrl('a.png'));
    const b = new URL(await storage.getSignedUrl('b.png'));
    const short = new URL(await storage.getSignedUrl('a.png', { ttlSeconds: 60 }));
    const now = Math.floor(clock.now().getTime() / 1000);
    expect(Number(a.searchParams.get('expires'))).toBe(now + 300);
    expect(Number(short.searchParams.get('expires'))).toBe(now + 60);
    expect(a.searchParams.get('signature')).not.toBe(b.searchParams.get('signature'));
    expect(a.searchParams.get('signature')).not.toBe(short.searchParams.get('signature'));
  });

  it('refuses unsafe keys everywhere', async () => {
    const storage = new FakeObjectStorage();
    await expect(
      storage.put({ key: '../x', body: Buffer.alloc(1), contentType: 'image/png' }),
    ).rejects.toThrow();
    await expect(storage.exists('../x')).rejects.toBeInstanceOf(StorageError);
    await expect(storage.getSignedUrl('../x')).rejects.toBeInstanceOf(StorageError);
    await expect(storage.delete('../x')).rejects.toBeInstanceOf(StorageError);
  });
});

describe('createObjectStorage', () => {
  const base = {
    STORAGE_PROVIDER: 'fake' as const,
    R2_ACCOUNT_ID: undefined,
    R2_ACCESS_KEY_ID: undefined,
    R2_SECRET_ACCESS_KEY: undefined,
    R2_BUCKET: undefined,
    R2_ENDPOINT: undefined,
    STORAGE_SIGNED_URL_TTL: 300,
  };

  it('builds the in-memory storage for "fake"', () => {
    expect(createObjectStorage(base).name).toBe('fake');
  });

  it('builds Cloudflare R2 for "r2"', () => {
    const storage = createObjectStorage({
      ...base,
      STORAGE_PROVIDER: 'r2',
      R2_ACCOUNT_ID: 'acct',
      R2_ACCESS_KEY_ID: 'key',
      R2_SECRET_ACCESS_KEY: 'secret',
      R2_BUCKET: 'bucket',
    });
    expect(storage.name).toBe('r2');
  });

  it('stops with a clear message when R2 settings are missing', () => {
    expect(() =>
      createObjectStorage({ ...base, STORAGE_PROVIDER: 'r2', R2_ACCOUNT_ID: 'acct' }),
    ).toThrow(/R2_ACCESS_KEY_ID/);
  });
});

describe('NoopMalwareScanner', () => {
  it('says plainly that it did not scan', async () => {
    const scanner = new NoopMalwareScanner();
    expect(scanner.name).toBe('none');
    expect(await scanner.scan()).toEqual({ status: 'skipped' });
  });
});

// A small S3-compatible server, so the adapter's real requests and its signed links can be checked.
interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

describe('R2ObjectStorage', () => {
  let server: Server;
  let endpoint: string;
  let seen: Seen[];
  let respond: (req: Seen, res: ServerResponse, attempt: number) => void;
  let attempts: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const record: Seen = {
          method: req.method ?? '',
          path: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks),
        };
        seen.push(record);
        attempts += 1;
        respond(record, res, attempts);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen = [];
    attempts = 0;
    respond = (_req, res) => {
      res.statusCode = 200;
      res.setHeader('ETag', '"abc"');
      res.end();
    };
  });

  const storage = (overrides: Partial<ConstructorParameters<typeof R2ObjectStorage>[0]> = {}) =>
    new R2ObjectStorage({
      endpoint,
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'super-secret-value-that-must-not-leak',
      bucket: 'dailyride-private',
      signedUrlTtlSeconds: 300,
      ...overrides,
    });

  it('stores a file with its type, size and a no-store cache header, in the right bucket and path', async () => {
    const body = Buffer.from('file-bytes');
    await storage().put({ key: 'kyc/u1/a.png', body, contentType: 'image/png' });
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request?.method).toBe('PUT');
    expect(request?.path.split('?')[0]).toBe('/dailyride-private/kyc/u1/a.png');
    expect(request?.headers['content-type']).toBe('image/png');
    expect(request?.headers['cache-control']).toBe('private, no-store');
    expect(request?.headers['content-length']).toBe(String(body.length));
    expect(request?.body.equals(body)).toBe(true);
    expect(String(request?.headers.authorization)).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request/,
    );
  });

  it('finds a file with HEAD, and reports a missing one as absent', async () => {
    expect(await storage().exists('a.png')).toBe(true);
    expect(seen[0]?.method).toBe('HEAD');
    respond = (_req, res) => {
      res.statusCode = 404;
      res.end();
    };
    expect(await storage().exists('missing.png')).toBe(false);
  });

  it('does not treat a server error as "missing"', async () => {
    respond = (_req, res) => {
      res.statusCode = 403;
      res.end();
    };
    await expect(storage().exists('a.png')).rejects.toBeInstanceOf(StorageError);
  });

  it('deletes with DELETE', async () => {
    respond = (_req, res) => {
      res.statusCode = 204;
      res.end();
    };
    await storage().delete('a.png');
    expect(seen[0]?.method).toBe('DELETE');
    expect(seen[0]?.path.split('?')[0]).toBe('/dailyride-private/a.png');
  });

  it('retries a failing request and then succeeds', async () => {
    respond = (_req, res, attempt) => {
      res.statusCode = attempt < 3 ? 503 : 200;
      res.end();
    };
    await storage().put({ key: 'a.png', body: Buffer.from('x'), contentType: 'image/png' });
    expect(seen).toHaveLength(3);
  });

  it('gives up after three attempts with a StorageError that hides the details', async () => {
    respond = (_req, res) => {
      res.statusCode = 500;
      res.end('<Error><Message>internal secret detail</Message></Error>');
    };
    const error = await storage()
      .put({ key: 'a.png', body: Buffer.from('x'), contentType: 'image/png' })
      .then(
        () => undefined,
        (e: unknown) => e as StorageError,
      );
    expect(error).toBeInstanceOf(StorageError);
    expect(error?.message).toBe('Could not store the file');
    expect(error?.message).not.toContain('secret');
    expect(seen).toHaveLength(3);
  });

  it('gives up on a request that never answers', async () => {
    respond = () => {
      /* never answers */
    };
    const started = Date.now();
    await expect(
      storage({ requestTimeoutMs: 200 }).put({
        key: 'a.png',
        body: Buffer.from('x'),
        contentType: 'image/png',
      }),
    ).rejects.toBeInstanceOf(StorageError);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses an unsafe key before anything is sent', async () => {
    const r2 = storage();
    for (const key of ['../x', '/x', 'a//b']) {
      await expect(
        r2.put({ key, body: Buffer.alloc(1), contentType: 'image/png' }),
      ).rejects.toBeInstanceOf(StorageError);
      await expect(r2.exists(key)).rejects.toBeInstanceOf(StorageError);
      await expect(r2.delete(key)).rejects.toBeInstanceOf(StorageError);
      await expect(r2.getSignedUrl(key)).rejects.toBeInstanceOf(StorageError);
    }
    expect(seen).toHaveLength(0);
  });

  describe('signed links', () => {
    it('are signed for the bucket and key, expire as asked, and hold no secret', async () => {
      const url = new URL(await storage().getSignedUrl('kyc/u1/a.png'));
      expect(url.origin).toBe(endpoint);
      expect(url.pathname).toBe('/dailyride-private/kyc/u1/a.png');
      expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
      expect(url.searchParams.get('X-Amz-Credential')).toMatch(
        /^AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request$/,
      );
      expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
      expect(url.toString()).not.toContain('super-secret-value');
      expect(seen).toHaveLength(0); // making a link needs no network call
    });

    it('use the lifetime given, and never more than an hour', async () => {
      const r2 = storage();
      expect(
        new URL(await r2.getSignedUrl('a.png', { ttlSeconds: 60 })).searchParams.get(
          'X-Amz-Expires',
        ),
      ).toBe('60');
      expect(
        new URL(await r2.getSignedUrl('a.png', { ttlSeconds: 999_999 })).searchParams.get(
          'X-Amz-Expires',
        ),
      ).toBe('3600');
    });

    it('differ per file', async () => {
      const r2 = storage();
      const a = new URL(await r2.getSignedUrl('a.png')).searchParams.get('X-Amz-Signature');
      const b = new URL(await r2.getSignedUrl('b.png')).searchParams.get('X-Amz-Signature');
      expect(a).not.toBe(b);
    });
  });

  describe('endpoint', () => {
    it('is built from the Cloudflare account id', async () => {
      const url = new URL(
        await new R2ObjectStorage({
          accountId: 'abc123',
          accessKeyId: 'k',
          secretAccessKey: 's',
          bucket: 'bkt',
          signedUrlTtlSeconds: 300,
        }).getSignedUrl('a.png'),
      );
      expect(url.hostname).toBe('abc123.r2.cloudflarestorage.com');
      expect(url.protocol).toBe('https:');
      expect(url.pathname).toBe('/bkt/a.png');
    });

    it('can be set in full, for example for the EU jurisdiction', async () => {
      const url = new URL(
        await new R2ObjectStorage({
          endpoint: 'https://abc123.eu.r2.cloudflarestorage.com',
          accessKeyId: 'k',
          secretAccessKey: 's',
          bucket: 'bkt',
          signedUrlTtlSeconds: 300,
        }).getSignedUrl('a.png'),
      );
      expect(url.hostname).toBe('abc123.eu.r2.cloudflarestorage.com');
    });

    it('needs an account id or an endpoint', () => {
      expect(
        () =>
          new R2ObjectStorage({
            accessKeyId: 'k',
            secretAccessKey: 's',
            bucket: 'b',
            signedUrlTtlSeconds: 300,
          }),
      ).toThrow(/account id or an endpoint/);
    });
  });
});
