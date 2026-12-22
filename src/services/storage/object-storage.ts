/**
 * Private file storage. The application only knows this interface, never a vendor: today Cloudflare R2
 * (`r2-storage.ts`), and an in-memory fake for development and tests (`fake-storage.ts`).
 *
 * Files are private. Nothing is served from the bucket directly: a person gets a signed link that works for a
 * short time (STORAGE_SIGNED_URL_TTL) and is made on demand for someone who is allowed to see the file.
 */
export interface PutObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface ObjectStorage {
  readonly name: string;
  /** Stores a file. Overwrites an existing key. */
  put(input: PutObjectInput): Promise<void>;
  exists(key: string): Promise<boolean>;
  /** A link that downloads the file until it expires. Does not check that the file exists. */
  getSignedUrl(key: string, options?: { ttlSeconds?: number }): Promise<string>;
  /** Removes a file. Removing a file that is not there is not an error. */
  delete(key: string): Promise<void>;
}

/** Thrown for any failure of the storage service. The message is safe to log and never contains secrets. */
export class StorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StorageError';
  }
}

/**
 * Keys are made by the application (`kyc/<owner id>/<random>.<ext>`), never from a client's file name. This
 * check is a second guard: a key with `..`, a leading slash or odd characters is refused.
 */
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,254}$/;
export function assertSafeKey(key: string): void {
  if (!KEY_PATTERN.test(key) || key.includes('..') || key.includes('//')) {
    throw new StorageError('Invalid storage key');
  }
}
