import { createHmac, randomBytes } from 'node:crypto';
import { systemClock, type Clock } from '../../utils/date.js';
import { assertSafeKey, type ObjectStorage, type PutObjectInput } from './object-storage.js';

/** A bad key is a rejected promise, like every other failure of a storage call, never a synchronous throw. */
function badKey(key: string): Promise<never> | undefined {
  try {
    assertSafeKey(key);
    return undefined;
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

export interface FakeStoredObject {
  body: Buffer;
  contentType: string;
  storedAt: Date;
}

export interface FakeStorageOptions {
  /** Default lifetime of a link, in seconds. */
  signedUrlTtlSeconds?: number;
  clock?: Clock;
}

/**
 * Development and test stand-in for the real storage. Files live in memory and vanish when the process ends.
 * Links look like real ones (host, expiry, signature) but point nowhere. The production configuration
 * refuses it.
 */
export class FakeObjectStorage implements ObjectStorage {
  readonly name = 'fake';
  private readonly objects = new Map<string, FakeStoredObject>();
  private readonly secret = randomBytes(16);
  private readonly clock: Clock;
  private readonly defaultTtl: number;

  constructor(options: FakeStorageOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.defaultTtl = options.signedUrlTtlSeconds ?? 300;
  }

  put({ key, body, contentType }: PutObjectInput): Promise<void> {
    const invalid = badKey(key);
    if (invalid) return invalid;
    this.objects.set(key, { body: Buffer.from(body), contentType, storedAt: this.clock.now() });
    return Promise.resolve();
  }

  exists(key: string): Promise<boolean> {
    const invalid = badKey(key);
    if (invalid) return invalid;
    return Promise.resolve(this.objects.has(key));
  }

  getSignedUrl(key: string, options: { ttlSeconds?: number } = {}): Promise<string> {
    const invalid = badKey(key);
    if (invalid) return invalid;
    const expires =
      Math.floor(this.clock.now().getTime() / 1000) + (options.ttlSeconds ?? this.defaultTtl);
    const signature = createHmac('sha256', this.secret)
      .update(`${key}\n${String(expires)}`)
      .digest('hex');
    return Promise.resolve(
      `https://fake-storage.invalid/${key}?expires=${String(expires)}&signature=${signature}`,
    );
  }

  delete(key: string): Promise<void> {
    const invalid = badKey(key);
    if (invalid) return invalid;
    this.objects.delete(key);
    return Promise.resolve();
  }

  // Test helpers -------------------------------------------------------------------------------

  /** The stored file, or undefined. */
  read(key: string): FakeStoredObject | undefined {
    return this.objects.get(key);
  }

  /** Every stored key, sorted. */
  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  clear(): void {
    this.objects.clear();
  }
}
