import { Router } from 'express';
import { createHealthController } from '../controllers/health.controller.js';
import type { ReadinessCheck } from '../interfaces/health.interface.js';

/**
 * Flat Express router for liveness (`GET /health`) and readiness (`GET /health/ready`) probes.
 */
export function createHealthRouter(readinessChecks: readonly ReadinessCheck[]): Router {
  const router = Router();
  const controller = createHealthController(readinessChecks);

  router.get('/health', controller.liveness);
  router.get('/health/ready', controller.readiness);

  return router;
}
