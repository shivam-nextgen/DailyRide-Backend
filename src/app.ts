import express, { type Express } from 'express';
import type { CreateAppOptions } from '@/bootstrap/app-options.js';
import { buildRouteRegistryDependencies } from '@/bootstrap/container.js';
import { getEnv } from '@/config/env.js';
import { getLogger } from '@/config/logger.js';
import { registerSwagger } from '@/docs/swagger.js';
import { errorHandler } from '@/middlewares/error-handler.js';
import { createHttpLogger } from '@/middlewares/http-logger.js';
import { notFound } from '@/middlewares/not-found.js';
import { createRateLimiter } from '@/middlewares/rate-limit.js';
import { requestContext } from '@/middlewares/request-context.js';
import { createCors, createHelmet } from '@/middlewares/security.js';
import { createRouteRegistry, mountRoutes, normalizePrefix } from '@/modules/index.js';

export type { CreateAppOptions };

/**
 * Creates and configures the Express application.
 * Startup and graceful shutdown belong to `server.ts`; dependency wiring lives in `bootstrap/container.ts`.
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const env = options.env ?? getEnv();
  const app = express();
  app.disable('x-powered-by');
  // Number of reverse proxies in front of the app. Controls req.ip and therefore rate limiting.
  app.set('trust proxy', env.TRUST_PROXY);

  // Request ID first so every later middleware and log line can use it.
  app.use(requestContext);
  app.use(createHttpLogger(options.logger ?? getLogger()));

  // Security baseline: headers, CORS allowlist, rate limit, raw Razorpay webhook body, then JSON body.
  app.use(createHelmet({ upgradeInsecureRequests: env.NODE_ENV === 'production' }));
  app.use(createCors(env.CORS_ALLOWED_ORIGINS));
  app.use(createRateLimiter({ windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX }));
  app.use(
    `${normalizePrefix(env.API_PREFIX)}/payments/webhook`,
    express.raw({ type: 'application/json', limit: '256kb' }),
  );
  app.use(express.json({ limit: env.BODY_LIMIT }));

  const registryDeps = buildRouteRegistryDependencies(env, options);
  mountRoutes(app, createRouteRegistry(registryDeps), env.API_PREFIX);

  // OpenAPI docs: /docs and /docs.json. Disabled by default in production (SWAGGER_ENABLED).
  registerSwagger(app, { enabled: env.SWAGGER_ENABLED, apiPrefix: env.API_PREFIX });

  // notFound and errorHandler must stay last, in this order.
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
