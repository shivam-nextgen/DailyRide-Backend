import express, { type Express } from 'express';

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
    res.status(200).json({ success: true, message: 'OK', data: { status: 'up' } });
  });

  return app;
}
