import type { Redis } from 'ioredis';

/**
 * Sessions that ended (logout, a replayed refresh token, a blocked account, a new sign-in on the same device).
 * Their access tokens are still cryptographically valid until they expire, so the middleware asks this store
 * on every request. Entries only need to live as long as an access token can, so they expire by themselves.
 * The store is shared by all API instances (Redis).
 */
export interface SessionRevocations {
  revoke(sessionIds: readonly string[], ttlSeconds: number): Promise<void>;
  isRevoked(sessionId: string): Promise<boolean>;
}

export class RedisSessionRevocations implements SessionRevocations {
  constructor(
    private readonly redis: () => Redis,
    private readonly prefix = 'dailyride:session-revoked:',
  ) {}

  async revoke(sessionIds: readonly string[], ttlSeconds: number): Promise<void> {
    if (sessionIds.length === 0) return;
    const pipeline = this.redis().multi();
    for (const id of sessionIds) pipeline.set(`${this.prefix}${id}`, '1', 'EX', ttlSeconds);
    const results = await pipeline.exec();
    const failed = results?.find(([error]) => error);
    if (failed?.[0]) throw failed[0];
  }

  async isRevoked(sessionId: string): Promise<boolean> {
    return (await this.redis().exists(`${this.prefix}${sessionId}`)) === 1;
  }
}

/** Single-process store for tests and local tools. Does not share state between instances. */
export class InMemorySessionRevocations implements SessionRevocations {
  private readonly entries = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  revoke(sessionIds: readonly string[], ttlSeconds: number): Promise<void> {
    for (const id of sessionIds) this.entries.set(id, this.now() + ttlSeconds * 1000);
    return Promise.resolve();
  }

  isRevoked(sessionId: string): Promise<boolean> {
    const until = this.entries.get(sessionId);
    return Promise.resolve(until !== undefined && until > this.now());
  }
}
