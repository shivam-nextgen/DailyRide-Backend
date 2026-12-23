import { jest } from '@jest/globals';
import type { Redis } from 'ioredis';
import { parseEnv } from '../../../src/config/env.js';
import { InMemoryRateLimiter, RedisRateLimiter } from '../../../src/services/rate-limiter.js';

describe('OTP hourly rate limit default & failed-send refund', () => {
  it('defaults OTP_SEND_LIMIT_PER_HOUR to 15', () => {
    const env = parseEnv({ NODE_ENV: 'development' });
    expect(env.OTP_SEND_LIMIT_PER_HOUR).toBe(15);
  });

  it('refunds consumed slots in InMemoryRateLimiter without going below zero', async () => {
    const limiter = new InMemoryRateLimiter(() => 1_000_000);
    const key = 'otp-send:+917265876203';

    const first = await limiter.consume(key, { limit: 2, windowSeconds: 3600 });
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(1);

    // Failed send -> refund slot.
    await limiter.refund(key);

    const second = await limiter.consume(key, { limit: 2, windowSeconds: 3600 });
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(1);

    // Refunding past zero is a safe no-op.
    await limiter.refund(key);
    await limiter.refund(key);
    await limiter.refund(key);

    const third = await limiter.consume(key, { limit: 2, windowSeconds: 3600 });
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBe(1);
  });

  it('executes atomic Lua refund script in RedisRateLimiter', async () => {
    const evalFn = jest.fn(() => Promise.resolve(0));
    const redis = { eval: evalFn } as unknown as Redis;
    const limiter = new RedisRateLimiter(() => redis);

    await limiter.refund('otp-send:+917265876203');
    expect(evalFn).toHaveBeenCalledTimes(1);
    const callArgs = evalFn.mock.calls[0] as unknown[];
    expect(callArgs[1]).toBe(1);
    expect(callArgs[2]).toBe('dailyride:rl:otp-send:+917265876203');
  });
});
