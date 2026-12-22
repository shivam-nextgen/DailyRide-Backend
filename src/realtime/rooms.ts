/** Canonical Socket.IO namespace and room names (architecture doc section 8.9). */
export const RIDES_NAMESPACE = '/rides';
export const ADMIN_ROOM = 'admin';

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

export function rideRoom(rideId: string): string {
  return `ride:${rideId}`;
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
  if (typeof input.authorizationHeader === 'string') {
    const match = /^Bearer\s+(\S+)$/i.exec(input.authorizationHeader.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}

/**
 * Strict CORS origin evaluator for Socket.IO connections.
 * Native mobile clients typically omit the `Origin` header (`undefined`); browser origins must
 * exactly match one entry in `allowedOrigins`. Never treats `*` as allowed.
 */
export function isSocketOriginAllowed(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (origin === undefined || origin === '') return true;
  if (origin === '*') return false;
  return allowedOrigins.includes(origin);
}

export interface ConnectionLimitConfig {
  maxTotal: number;
  maxPerUser: number;
}

export type AcquireResult =
  { allowed: true } | { allowed: false; reason: 'global_limit' | 'user_limit' };

/**
 * Tracks active Socket.IO connections per instance to enforce global and per-user caps.
 * Safe against double-release (`release` is idempotent per socket ID).
 */
export class SocketConnectionTracker {
  private readonly maxTotal: number;
  private readonly maxPerUser: number;
  private readonly bySocket = new Map<string, string>();
  private readonly perUser = new Map<string, number>();

  constructor(config: ConnectionLimitConfig) {
    if (!Number.isSafeInteger(config.maxTotal) || config.maxTotal < 1) {
      throw new RangeError('maxTotal must be a positive integer');
    }
    if (!Number.isSafeInteger(config.maxPerUser) || config.maxPerUser < 1) {
      throw new RangeError('maxPerUser must be a positive integer');
    }
    this.maxTotal = config.maxTotal;
    this.maxPerUser = config.maxPerUser;
  }

  tryAcquire(socketId: string, userId: string): AcquireResult {
    if (this.bySocket.has(socketId)) return { allowed: true };
    if (this.bySocket.size >= this.maxTotal) {
      return { allowed: false, reason: 'global_limit' };
    }
    const current = this.perUser.get(userId) ?? 0;
    if (current >= this.maxPerUser) {
      return { allowed: false, reason: 'user_limit' };
    }
    this.bySocket.set(socketId, userId);
    this.perUser.set(userId, current + 1);
    return { allowed: true };
  }

  release(socketId: string): void {
    const userId = this.bySocket.get(socketId);
    if (!userId) return;
    this.bySocket.delete(socketId);
    const next = (this.perUser.get(userId) ?? 1) - 1;
    if (next <= 0) this.perUser.delete(userId);
    else this.perUser.set(userId, next);
  }

  stats(): { total: number; uniqueUsers: number } {
    return { total: this.bySocket.size, uniqueUsers: this.perUser.size };
  }
}
