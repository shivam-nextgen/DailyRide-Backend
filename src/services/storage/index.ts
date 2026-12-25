import type { Env } from '../../config/env.js';
import { FakeObjectStorage } from './fake-storage.js';
import type { ObjectStorage } from './object-storage.js';
import { R2ObjectStorage } from './r2-storage.js';

export { FakeObjectStorage } from './fake-storage.js';
export { R2ObjectStorage } from './r2-storage.js';
export {
  assertSafeKey,
  StorageError,
  type ObjectStorage,
  type PutObjectInput,
} from './object-storage.js';
export { buildUserStorageFolder } from './user-folder.js';

type StorageEnv = Pick<
  Env,
  | 'STORAGE_PROVIDER'
  | 'R2_ACCOUNT_ID'
  | 'R2_ACCESS_KEY_ID'
  | 'R2_SECRET_ACCESS_KEY'
  | 'R2_BUCKET'
  | 'R2_ENDPOINT'
  | 'STORAGE_SIGNED_URL_TTL'
>;

/** Builds the storage chosen by STORAGE_PROVIDER. The environment validation guarantees the R2 settings exist. */
export function createObjectStorage(env: StorageEnv): ObjectStorage {
  if (env.STORAGE_PROVIDER === 'fake') {
    return new FakeObjectStorage({ signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL });
  }
  if (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.R2_BUCKET) {
    throw new Error(
      'STORAGE_PROVIDER=r2 needs R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET',
    );
  }
  return new R2ObjectStorage({
    accountId: env.R2_ACCOUNT_ID,
    endpoint: env.R2_ENDPOINT,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    bucket: env.R2_BUCKET,
    signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
  });
}

let shared: ObjectStorage | undefined;
/** The process-wide storage. Created on first use from the validated environment. */
export function getObjectStorage(env: StorageEnv): ObjectStorage {
  shared ??= createObjectStorage(env);
  return shared;
}

/** Test helper: drops the cached storage. */
export function resetObjectStorage(): void {
  shared = undefined;
}
