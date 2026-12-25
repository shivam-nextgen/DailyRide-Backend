/** Bounded Bearer token regex preventing excessive regex work on oversized headers. */
export const BEARER_TOKEN_PATTERN = /^Bearer\s+(\S{1,4096})$/i;

/** Extracts the bearer token from an `Authorization` header string, or `null` if absent/invalid. */
export function extractBearerToken(authorizationHeader: unknown): string | null {
  if (typeof authorizationHeader !== 'string') return null;
  const match = BEARER_TOKEN_PATTERN.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}
