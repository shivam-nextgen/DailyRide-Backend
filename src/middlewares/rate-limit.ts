import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { getLogger } from '../config/logger.js';
import { AppError } from '../errors/app-error.js';
import type { RateLimiter } from '../services/rate-limiter.js';

export interface RateLimitOptions {
  windowMs: number;
  limit: number;
}

/**
 * Baseline per-IP rate limit for the whole API. Counters live in process memory,
 * so each API instance counts separately. A Redis-backed store and per-route policies
 * (OTP, login, search, booking, top-up) replace this once Redis exists (A08 and later).
 *
 * The client IP comes from req.ip, which honours the `trust proxy` setting. Without the
 * correct hop count behind a load balancer, every client shares the proxy's IP.
 */
export function createRateLimiter({ windowMs, limit }: RateLimitOptions): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => req.path === '/health' || req.path === '/health/ready',
    handler: (_req, _res, next) => {
      next(new AppError('RATE_LIMITED', 'Too many requests. Please try again later.'));
    },
  });
}

export interface RouteLimitOptions {
  /** Short name for the policy, part of the counter key, for example `auth-ip`. */
  name: string;
  limit: number;
  windowSeconds: number;
  /** What to count by. Defaults to the client IP. */
  key?: (req: Parameters<RequestHandler>[0]) => string;
}

/**
 * Per-route limit backed by a counter shared by all API instances (Redis in production). Use it for
 * sensitive endpoints such as OTP login, where an in-memory count per instance would multiply the limit
 * by the number of instances. A denied request gets 429 with a Retry-After header.
 *
 * If the counter store is down the request is refused with 503 instead of being let through. These routes
 * cost money (SMS) or protect accounts, so failing open would remove the protection exactly when the system
 * is unhealthy.
 */
export function createRouteLimit(limiter: RateLimiter, options: RouteLimitOptions): RequestHandler {
  const { name, limit, windowSeconds } = options;
  const keyOf = options.key ?? ((req) => req.ip ?? 'unknown');
  return async (req, _res, next) => {
    try {
      const result = await limiter.consume(`${name}:${keyOf(req)}`, { limit, windowSeconds });
      if (!result.allowed) {
        next(
          new AppError('RATE_LIMITED', 'Too many requests. Please try again later.', {
            retryAfterSeconds: result.retryAfterSeconds,
          }),
        );
        return;
      }
      next();
    } catch (error) {
      getLogger().warn(
        { err: error, policy: name },
        'Rate limit store unavailable, refusing the request',
      );
      next(
        new AppError(
          'SERVICE_UNAVAILABLE',
          'Service temporarily unavailable. Please try again shortly.',
          { retryAfterSeconds: 5 },
        ),
      );
    }
  };
}
