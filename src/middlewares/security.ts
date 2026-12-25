import cors from 'cors';
import type { RequestHandler } from 'express';
import helmet from 'helmet';

/**
 * Secure response headers (CSP, HSTS, nosniff, frame-ancestors and so on).
 * Helmet defaults suit a JSON API. The Swagger UI route (A11) will need a relaxed policy.
 */
export function createHelmet(options: { upgradeInsecureRequests?: boolean } = {}): RequestHandler {
  const upgrade = options.upgradeInsecureRequests ?? true;
  if (upgrade) return helmet();
  // In local HTTP dev/LAN testing (e.g. http://192.168.x.x:3000/docs), Helmet's default
  // `upgrade-insecure-requests` makes browsers rewrite Swagger UI asset requests to https:// and fail.
  return helmet({
    contentSecurityPolicy: {
      directives: {
        upgradeInsecureRequests: null,
      },
    },
  });
}

/**
 * CORS with an explicit origin allowlist. Requests without an Origin header (mobile apps,
 * server-to-server, curl) are not browser cross-origin requests and are unaffected.
 * Origins that are not listed get no CORS headers, so the browser blocks the response.
 * Credentials are allowed only for listed origins; a wildcard is never used.
 */
export function createCors(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return cors({
    origin: (origin, callback) => {
      callback(null, origin !== undefined && allowed.has(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
    maxAge: 600,
  });
}
