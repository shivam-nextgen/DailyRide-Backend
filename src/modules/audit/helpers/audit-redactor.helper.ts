const MAX_DEPTH = 8;

const SENSITIVE_KEY_PARTS = [
  'password',
  'token',
  'secret',
  'otp',
  'signature',
  'apikey',
  'bankaccount',
  'accountnumber',
  'upi',
  'documentnumber',
  'aadhaar',
  'pannumber',
  'licencenumber',
  'ocrrawtext',
  'fronturl',
  'backurl',
  'twofactor',
  'authorization',
  'cookie',
];

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => lower.includes(part));
}

/**
 * Recursively clones an audit payload while redacting secret/PII keys (`[REDACTED]`)
 * and normalizing Mongoose ObjectIds into hex strings.
 */
export function redactForAudit(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (depth >= MAX_DEPTH) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map((item) => redactForAudit(item, depth + 1));
  if ('toHexString' in value && typeof value.toHexString === 'function') {
    return (value as { toHexString(): string }).toHexString();
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      isSensitiveKey(key) && typeof item !== 'boolean' && typeof item !== 'number'
        ? '[REDACTED]'
        : redactForAudit(item, depth + 1),
    ]),
  );
}
