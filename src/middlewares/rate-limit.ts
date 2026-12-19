import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AppError } from '../errors/app-error.js';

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
