import type {
  AcquireResult,
  ConnectionLimitConfig,
  ConnectionTracker,
} from '../interfaces/realtime.interface.js';

/**
 * Tracks active Socket.IO connections per instance to enforce global and per-principal caps.
 * `release` is idempotent per socket ID so double disconnects never corrupt counters.
 */
export class SocketConnectionTracker implements ConnectionTracker {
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

  tryAcquire(socketId: string, principalKey: string): AcquireResult {
    if (this.bySocket.has(socketId)) return { allowed: true };
    if (this.bySocket.size >= this.maxTotal) {
      return { allowed: false, reason: 'global_limit' };
    }
    const current = this.perUser.get(principalKey) ?? 0;
    if (current >= this.maxPerUser) {
      return { allowed: false, reason: 'user_limit' };
    }
    this.bySocket.set(socketId, principalKey);
    this.perUser.set(principalKey, current + 1);
    return { allowed: true };
  }

  release(socketId: string): void {
    const principalKey = this.bySocket.get(socketId);
    if (!principalKey) return;
    this.bySocket.delete(socketId);
    const next = (this.perUser.get(principalKey) ?? 1) - 1;
    if (next <= 0) this.perUser.delete(principalKey);
    else this.perUser.set(principalKey, next);
  }

  stats(): { total: number; uniqueUsers: number } {
    return { total: this.bySocket.size, uniqueUsers: this.perUser.size };
  }
}
