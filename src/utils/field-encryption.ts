import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Encrypts one sensitive value (for example a driving-licence number) so that the database alone does not
 * reveal it. AES-256-GCM: the data is private and any change to it is detected.
 *
 * The result is `v1:<iv>:<tag>:<data>` (base64url parts). Each call uses a new random IV, so the same value
 * never encrypts the same way twice. `context` is bound to the ciphertext (as authenticated data), so a value
 * copied into another record, field or owner fails to decrypt. Use something like
 * `driverDocuments.documentNumber:<driverId>`.
 *
 * The key is DATA_ENCRYPTION_KEY (32 bytes). Losing it makes the stored values unreadable, and replacing it
 * needs a re-encryption job, so keep it in the secret store with a backup.
 */
const VERSION = 'v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

export function parseDataKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(`The encryption key must be ${String(KEY_BYTES)} bytes (base64)`);
  }
  return key;
}

export function encryptField(key: Buffer, plaintext: string, context: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    data.toString('base64url'),
  ].join(':');
}

/** Throws if the value was changed, belongs to another context, or was encrypted with another key. */
export function decryptField(key: Buffer, stored: string, context: string): string {
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('Unsupported encrypted value');
  const [, iv, tag, data] = parts as [string, string, string, string];
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
