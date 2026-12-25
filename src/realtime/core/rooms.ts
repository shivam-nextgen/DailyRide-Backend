import { extractBearerToken } from '@/utils/auth-header.js';

/** Canonical primary passenger/driver multiplexed Socket.IO namespace. */
export const RIDES_NAMESPACE = '/rides';
/** Operations monitoring Socket.IO namespace for authenticated admins. */
export const ADMIN_NAMESPACE = '/admin';
/** Canonical shared admin room name. */
export const ADMIN_ROOM = 'admin';

/** Builds the private per-user notification & dispatch room name (`user:{userId}`). */
export function userRoom(userId: string): string {
  return `user:${userId}`;
}

/** Builds the live ride telemetry room name (`ride:{rideId}`). */
export function rideRoom(rideId: string): string {
  return `ride:${rideId}`;
}

/** Builds a feature-scoped conversation room name (`chat:{threadId}`). */
export function chatRoom(threadId: string): string {
  return `chat:${threadId}`;
}

/** Builds a live delivery order telemetry room name (`delivery:{orderId}`). */
export function deliveryRoom(orderId: string): string {
  return `delivery:${orderId}`;
}

/**
 * Extracts a bearer token from a Socket.IO handshake (`auth.token` first, then the
 * `Authorization: Bearer <token>` header). Never reads tokens from URL query strings so tokens
 * do not leak into proxy/access logs.
 */
export function extractHandshakeToken(input: {
  auth?: unknown;
  authorizationHeader?: unknown;
}): string | null {
  if (typeof input.auth === 'object' && input.auth !== null) {
    const raw = (input.auth as Record<string, unknown>)['token'];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  const headerToken = extractBearerToken(input.authorizationHeader);
  if (headerToken) return headerToken;
  return null;
}

/**
 * Strict CORS origin evaluator for Socket.IO connections.
 * Native mobile clients omit `Origin` (`undefined`); browser clients must exact-match an entry in
 * `allowedOrigins`. Never permits wildcard `*`.
 */
export function isSocketOriginAllowed(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (origin === undefined || origin === '') return true;
  if (origin === '*') return false;
  return allowedOrigins.includes(origin);
}
