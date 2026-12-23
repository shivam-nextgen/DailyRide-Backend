import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  assertSafeKey,
  StorageError,
  type ObjectStorage,
  type PutObjectInput,
} from './object-storage.js';

export interface R2Options {
  /** Cloudflare account id. Builds the endpoint `https://<id>.r2.cloudflarestorage.com` unless `endpoint` is set. */
  accountId?: string | undefined;
  /** Full endpoint, for the EU jurisdiction (`https://<id>.eu.r2.cloudflarestorage.com`) or a local S3 server. */
  endpoint?: string | undefined;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  signedUrlTtlSeconds: number;
  /** Per request limit. A stuck call must not hold an upload open for long. */
  requestTimeoutMs?: number;
  /** Replaces the S3 client. For tests. */
  client?: S3Client;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** R2 allows links of up to 7 days. Documents never need more than an hour. */
const MAX_TTL_SECONDS = 3600;

/**
 * Cloudflare R2 through its S3-compatible API. R2 buckets are private unless someone turns on a public
 * address; this adapter never relies on that and only hands out signed links.
 *
 * Note: the checksum settings are "when required". The default of recent AWS SDK versions adds checksum
 * trailers that R2 does not accept for every request type.
 */
export class R2ObjectStorage implements ObjectStorage {
  readonly name = 'r2';
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly defaultTtl: number;
  private readonly timeoutMs: number;

  constructor(options: R2Options) {
    const endpoint =
      options.endpoint ??
      (options.accountId ? `https://${options.accountId}.r2.cloudflarestorage.com` : undefined);
    if (!endpoint) throw new Error('R2 needs an account id or an endpoint');
    try {
      new URL(endpoint);
    } catch {
      throw new Error(
        'Invalid R2 endpoint URL. Set R2_ACCOUNT_ID to only the Cloudflare Account ID (not a full URL), or set a valid R2_ENDPOINT.',
      );
    }
    this.bucket = options.bucket;
    this.defaultTtl = options.signedUrlTtlSeconds;
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.client =
      options.client ??
      new S3Client({
        region: 'auto',
        endpoint,
        credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
        // A local S3 server needs the bucket in the path, R2 accepts both. Path style works for both.
        forcePathStyle: true,
        maxAttempts: 3,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
  }

  private signal(): AbortSignal {
    return AbortSignal.timeout(this.timeoutMs);
  }

  async put({ key, body, contentType }: PutObjectInput): Promise<void> {
    assertSafeKey(key);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ContentLength: body.length,
          // Documents are personal data: no shared cache may keep a copy.
          CacheControl: 'private, no-store',
        }),
        { abortSignal: this.signal() },
      );
    } catch (error) {
      throw new StorageError('Could not store the file', { cause: error });
    }
  }

  async exists(key: string): Promise<boolean> {
    assertSafeKey(key);
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: this.signal(),
      });
      return true;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (status === 404 || (error as { name?: string }).name === 'NotFound') return false;
      throw new StorageError('Could not check the file', { cause: error });
    }
  }

  async getSignedUrl(key: string, options: { ttlSeconds?: number } = {}): Promise<string> {
    assertSafeKey(key);
    const ttl = Math.min(options.ttlSeconds ?? this.defaultTtl, MAX_TTL_SECONDS);
    try {
      return await getSignedUrl(
        this.client,
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        {
          expiresIn: ttl,
        },
      );
    } catch (error) {
      throw new StorageError('Could not create a download link', { cause: error });
    }
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: this.signal(),
      });
    } catch (error) {
      throw new StorageError('Could not delete the file', { cause: error });
    }
  }
}
