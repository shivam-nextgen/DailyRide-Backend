import { fileURLToPath } from 'node:url';
import { inertAuthDependencies } from '../src/modules/auth/auth.routes.js';
import { inertAdminAuthDependencies } from '../src/modules/admin/admin-auth.routes.js';
import { inertAdminConfigDependencies } from '../src/modules/admin/admin-config.routes.js';
import { inertAdminOpsDependencies } from '../src/modules/admin/admin-ops.routes.js';
import { inertDriverReviewDependencies } from '../src/modules/driver/review.routes.js';
import { inertDriverDocumentsDependencies } from '../src/modules/driver/document.routes.js';
import { inertDriverDependencies } from '../src/modules/driver/driver.routes.js';
import { inertBookingsDependencies } from '../src/modules/bookings/bookings.routes.js';
import { inertMapsDependencies } from '../src/modules/maps/maps.routes.js';
import { inertPaymentsDependencies } from '../src/modules/payments/payments.routes.js';
import { inertPayoutsDependencies } from '../src/modules/payouts/payouts.routes.js';
import { inertReviewsDependencies } from '../src/modules/reviews/review.routes.js';
import { inertSupportDependencies } from '../src/modules/support/support.routes.js';
import { inertSosDependencies } from '../src/modules/sos/sos.routes.js';
import { inertRideDependencies } from '../src/modules/rides/ride.routes.js';
import { inertVehicleDependencies } from '../src/modules/vehicles/vehicle.routes.js';
import { inertUsersDependencies } from '../src/modules/users/users.routes.js';
import { createRouteRegistry } from '../src/modules/index.js';
import { listRoutes, toOpenApiPath, type RouteEntry } from '../src/modules/route-inventory.js';
import { loadOpenApiFile } from './openapi-lint.js';

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch'] as const;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Operations in the contract. A path item with a path-level server that has no path component
 * (for example `http://localhost:3000`) lives at the application root, outside the API prefix.
 */
export function documentedOperations(document: unknown): RouteEntry[] {
  if (!isObject(document) || !isObject(document['paths'])) return [];
  const entries: RouteEntry[] = [];

  for (const [path, item] of Object.entries(document['paths'])) {
    if (!isObject(item)) continue;
    const servers = Array.isArray(item['servers']) ? item['servers'] : [];
    const atRoot = servers.some((server) => {
      if (!isObject(server) || typeof server['url'] !== 'string') return false;
      return new URL(server['url']).pathname === '/';
    });
    for (const method of METHODS) {
      if (isObject(item[method])) {
        entries.push({ method: method.toUpperCase(), path, scope: atRoot ? 'root' : 'api' });
      }
    }
  }
  return entries;
}

const label = ({ method, path, scope }: RouteEntry): string =>
  `${method} ${scope === 'api' ? '/api/v1' : ''}${path}`;

/**
 * Compares registered routes with the contract. Returns problems for routes missing from the
 * contract and for documented operations that no route implements. Empty means in sync.
 */
export function checkRouteCoverage(routes: readonly RouteEntry[], document: unknown): string[] {
  const key = (e: RouteEntry): string => `${e.scope} ${e.method} ${e.path}`;
  const implemented = new Map(routes.map((r) => [key({ ...r, path: toOpenApiPath(r.path) }), r]));
  const documented = new Map(documentedOperations(document).map((d) => [key(d), d]));
  const problems: string[] = [];

  for (const [k, route] of implemented) {
    if (!documented.has(k)) {
      problems.push(
        `Undocumented route: ${label(route)} is registered but missing from openapi.yaml`,
      );
    }
  }
  for (const [k, operation] of documented) {
    if (!implemented.has(k)) {
      problems.push(
        `Stale documentation: ${label(operation)} is in openapi.yaml but no route implements it`,
      );
    }
  }
  return problems.sort();
}

function main(): void {
  const routes = listRoutes(
    createRouteRegistry({
      readinessChecks: [],
      auth: inertAuthDependencies(),
      users: inertUsersDependencies(),
      driver: inertDriverDependencies(),
      driverDocuments: inertDriverDocumentsDependencies(),
      adminAuth: inertAdminAuthDependencies(),
      adminConfig: inertAdminConfigDependencies(),
      adminOps: inertAdminOpsDependencies(),
      driverReview: inertDriverReviewDependencies(),
      vehicles: inertVehicleDependencies(),
      maps: inertMapsDependencies(),
      rides: inertRideDependencies(),
      payments: inertPaymentsDependencies(),
      bookings: inertBookingsDependencies(),
      payouts: inertPayoutsDependencies(),
      reviews: inertReviewsDependencies(),
      support: inertSupportDependencies(),
      sos: inertSosDependencies(),
    }),
  );
  const problems = checkRouteCoverage(routes, loadOpenApiFile());
  if (problems.length > 0) {
    console.error(`OpenAPI route coverage failed with ${String(problems.length)} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.info(`OpenAPI route coverage passed (${String(routes.length)} routes documented)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error('OpenAPI route coverage crashed', err);
    process.exit(1);
  }
}
