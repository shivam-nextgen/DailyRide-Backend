import { Router } from 'express';
import { AppError } from '../../errors/app-error.js';
import { successBody } from '../../utils/response.js';

export interface ReadinessResult {
  ready: boolean;
  /** Short, client-safe reason when not ready. */
  reason?: string;
}

export interface ReadinessCheck {
  name: string;
  check: () => Promise<ReadinessResult>;
}

async function runCheck({
  name,
  check,
}: ReadinessCheck): Promise<{ name: string } & ReadinessResult> {
  try {
    return { name, ...(await check()) };
  } catch {
    return { name, ready: false, reason: 'Check failed' };
  }
}

/**
 * `GET /health` reports process liveness only and never touches dependencies.
 * `GET /health/ready` reports whether dependencies can serve traffic (503 when not).
 * Load balancers use readiness to stop routing to an instance that lost its database.
 */
export function createHealthRouter(readinessChecks: readonly ReadinessCheck[]): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.status(200).json(successBody({ status: 'up' }));
  });

  router.get('/health/ready', async (_req, res) => {
    const results = await Promise.all(readinessChecks.map(runCheck));
    const failed = results.filter((result) => !result.ready);
    if (failed.length > 0) {
      throw new AppError('SERVICE_UNAVAILABLE', 'Service is not ready', {
        errors: failed.map(({ name, reason }) => ({ check: name, reason })),
      });
    }
    res.status(200).json(
      successBody({
        status: 'ready',
        checks: Object.fromEntries(results.map(({ name }) => [name, 'up'])),
      }),
    );
  });

  return router;
}
