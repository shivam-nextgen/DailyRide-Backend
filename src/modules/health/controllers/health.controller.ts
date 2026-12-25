import { AppError } from '@/errors/app-error.js';
import { successBody } from '@/utils/response.js';
import type {
  HealthController,
  ReadinessCheck,
  ReadinessResult,
} from '../interfaces/health.interface.js';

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

/** Creates HTTP controller handlers for `GET /health` and `GET /health/ready`. */
export function createHealthController(
  readinessChecks: readonly ReadinessCheck[],
): HealthController {
  return {
    liveness(_req, res) {
      res.status(200).json(successBody({ status: 'up' }));
    },

    async readiness(_req, res) {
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
    },
  };
}
