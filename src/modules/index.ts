import type { Express, Router } from 'express';
import { createAuthRouter, type AuthRouterDependencies } from './auth/auth.routes.js';
import {
  createAdminAuthRouter,
  type AdminAuthRouterDependencies,
} from './admin/admin-auth.routes.js';
import {
  createAdminConfigRouter,
  type AdminConfigRouterDependencies,
} from './admin/admin-config.routes.js';
import { createAdminOpsRouter, type AdminOpsRouterDependencies } from './admin/admin-ops.routes.js';
import {
  createDriverReviewRouter,
  type DriverReviewRouterDependencies,
} from './driver/review.routes.js';
import {
  createDriverDocumentsRouter,
  type DriverDocumentsRouterDependencies,
} from './driver/document.routes.js';
import { createDriverRouter, type DriverRouterDependencies } from './driver/driver.routes.js';
import { createHealthRouter, type ReadinessCheck } from './health/health.routes.js';
import {
  createBookingsRouter,
  type BookingsRouterDependencies,
} from './bookings/bookings.routes.js';
import { createMapsRouter, type MapsRouterDependencies } from './maps/maps.routes.js';
import {
  createPaymentsRouter,
  type PaymentsRouterDependencies,
} from './payments/payments.routes.js';
import { createPayoutsRouter, type PayoutsRouterDependencies } from './payouts/payouts.routes.js';
import { createReviewsRouter, type ReviewsRouterDependencies } from './reviews/review.routes.js';
import { createSupportRouter, type SupportRouterDependencies } from './support/support.routes.js';
import { createSosRouter, type SosRouterDependencies } from './sos/sos.routes.js';
import { createRideRouter, type RideRouterDependencies } from './rides/ride.routes.js';
import { createUsersRouter, type UsersRouterDependencies } from './users/users.routes.js';
import { createVehicleRouter, type VehicleRouterDependencies } from './vehicles/vehicle.routes.js';

/**
 * `root` routers are mounted at `/` (infrastructure such as health probes).
 * `api` routers are mounted under the API prefix (`/api/v1`) and hold all product endpoints.
 */
export type RouteScope = 'root' | 'api';

export interface RegisteredRouter {
  scope: RouteScope;
  router: Router;
}

export interface RouteRegistryDependencies {
  readinessChecks: readonly ReadinessCheck[];
  auth: AuthRouterDependencies;
  users: UsersRouterDependencies;
  driver: DriverRouterDependencies;
  driverDocuments: DriverDocumentsRouterDependencies;
  adminAuth: AdminAuthRouterDependencies;
  adminConfig: AdminConfigRouterDependencies;
  adminOps: AdminOpsRouterDependencies;
  driverReview: DriverReviewRouterDependencies;
  vehicles: VehicleRouterDependencies;
  maps: MapsRouterDependencies;
  rides: RideRouterDependencies;
  payments: PaymentsRouterDependencies;
  bookings: BookingsRouterDependencies;
  payouts: PayoutsRouterDependencies;
  reviews: ReviewsRouterDependencies;
  support: SupportRouterDependencies;
  sos: SosRouterDependencies;
}

/**
 * The one place where feature routers are registered.
 *
 * Every router listed here is mounted by the app AND enumerated by the OpenAPI coverage check
 * (`npm run openapi:coverage`), so an endpoint cannot ship without a documented operation.
 * Add each feature router here as `{ scope: 'api', router: createXxxRouter(...) }`.
 * Routers must be flat: no nested `router.use('/x', child)`, and string paths only.
 */
export function createRouteRegistry(deps: RouteRegistryDependencies): RegisteredRouter[] {
  return [
    { scope: 'root', router: createHealthRouter(deps.readinessChecks) },
    { scope: 'api', router: createAuthRouter(deps.auth) },
    { scope: 'api', router: createUsersRouter(deps.users) },
    { scope: 'api', router: createDriverRouter(deps.driver) },
    { scope: 'api', router: createDriverDocumentsRouter(deps.driverDocuments) },
    { scope: 'api', router: createAdminAuthRouter(deps.adminAuth) },
    { scope: 'api', router: createAdminConfigRouter(deps.adminConfig) },
    { scope: 'api', router: createAdminOpsRouter(deps.adminOps) },
    { scope: 'api', router: createDriverReviewRouter(deps.driverReview) },
    { scope: 'api', router: createVehicleRouter(deps.vehicles) },
    { scope: 'api', router: createMapsRouter(deps.maps) },
    { scope: 'api', router: createRideRouter(deps.rides) },
    { scope: 'api', router: createPaymentsRouter(deps.payments) },
    { scope: 'api', router: createBookingsRouter(deps.bookings) },
    { scope: 'api', router: createPayoutsRouter(deps.payouts) },
    { scope: 'api', router: createReviewsRouter(deps.reviews) },
    { scope: 'api', router: createSupportRouter(deps.support) },
    { scope: 'api', router: createSosRouter(deps.sos) },
  ];
}

/** Normalises an API prefix such as `api/v1` to `/api/v1`. */
export function normalizePrefix(prefix: string): string {
  return `/${prefix.replace(/^\/+|\/+$/g, '')}`;
}

/** Mounts every registered router: `root` at `/`, `api` under the API prefix. */
export function mountRoutes(
  app: Express,
  registry: readonly RegisteredRouter[],
  apiPrefix: string,
): void {
  const prefix = normalizePrefix(apiPrefix);
  for (const { scope, router } of registry) {
    if (scope === 'root') app.use(router);
    else app.use(prefix, router);
  }
}
