import express, { type Express } from 'express';
import { errorHandler } from './middlewares/error-handler.js';
import { notFound } from './middlewares/not-found.js';
import { successBody } from './utils/response.js';

/**
 * Creates and configures the Express application.
 * This function never calls listen(); server.ts owns startup and shutdown.
 * Security, logging, routing and error middleware are added by later tasks.
 */
export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');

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
