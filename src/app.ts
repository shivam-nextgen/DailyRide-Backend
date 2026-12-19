import express, { type Express } from 'express';
import type { Logger } from 'pino';
import { getLogger } from './config/logger.js';
import { errorHandler } from './middlewares/error-handler.js';
import { createHttpLogger } from './middlewares/http-logger.js';
import { notFound } from './middlewares/not-found.js';
import { requestContext } from './middlewares/request-context.js';
import { successBody } from './utils/response.js';

export interface CreateAppOptions {
  /** Logger used for access logs. Defaults to the process-wide logger. Tests inject their own. */
  logger?: Logger;
}

/**
 * Creates and configures the Express application.
 * This function never calls listen(); server.ts owns startup and shutdown.
 * Security middleware, routing and Swagger are added by later tasks.
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');

  // Request ID first so every later middleware and log line can use it.
  app.use(requestContext);
  app.use(createHttpLogger(options.logger ?? getLogger()));

  // Process liveness only. Dependency readiness checks arrive with the MongoDB/Redis tasks.
  app.get('/health', (_req, res) => {
    res.status(200).json(successBody({ status: 'up' }));
  });

  // Feature routers and Swagger are mounted above this line by later tasks.
  // notFound and errorHandler must stay last, in this order.
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
