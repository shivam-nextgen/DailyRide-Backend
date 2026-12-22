/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any */
import express, { Router, type RequestHandler } from 'express';
import request from 'supertest';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { checkRouteCoverage, documentedOperations } from '../../tools/openapi-coverage.js';
import {
  createRouteRegistry,
  mountRoutes,
  normalizePrefix,
  type RegisteredRouter,
} from '../../src/modules/index.js';
import { inertAuthDependencies } from '../../src/modules/auth/auth.routes.js';
import { inertAdminAuthDependencies } from '../../src/modules/admin/admin-auth.routes.js';
import { inertAdminConfigDependencies } from '../../src/modules/admin/admin-config.routes.js';
import { inertAdminOpsDependencies } from '../../src/modules/admin/admin-ops.routes.js';
import { inertDriverReviewDependencies } from '../../src/modules/driver/review.routes.js';
import { inertDriverDocumentsDependencies } from '../../src/modules/driver/document.routes.js';
import { inertDriverDependencies } from '../../src/modules/driver/driver.routes.js';
import { inertBookingsDependencies } from '../../src/modules/bookings/bookings.routes.js';
import { inertMapsDependencies } from '../../src/modules/maps/maps.routes.js';
import { inertPaymentsDependencies } from '../../src/modules/payments/payments.routes.js';
import { inertPayoutsDependencies } from '../../src/modules/payouts/payouts.routes.js';
import { inertReviewsDependencies } from '../../src/modules/reviews/review.routes.js';
import { inertSupportDependencies } from '../../src/modules/support/support.routes.js';
import { inertSosDependencies } from '../../src/modules/sos/sos.routes.js';
import { inertRideDependencies } from '../../src/modules/rides/ride.routes.js';
import { inertVehicleDependencies } from '../../src/modules/vehicles/vehicle.routes.js';
import { inertUsersDependencies } from '../../src/modules/users/users.routes.js';
import { listRoutes, toOpenApiPath } from '../../src/modules/route-inventory.js';
import { createTestApp } from '../support/fixtures.js';

const ok: RequestHandler = (_req, res) => {
  res.json({ ok: true });
};
const baseRegistry = () =>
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
  });
const doc = () => structuredClone(loadOpenApiFile()) as Record<string, any>;

function extra(scope: 'api' | 'root', setup: (router: Router) => void): RegisteredRouter {
  const router = Router();
  setup(router);
  return { scope, router };
}

describe('route inventory', () => {
  it('lists the registered routes with their scope', () => {
    expect(listRoutes(baseRegistry())).toEqual([
      { method: 'POST', path: '/admin/auth/change-password', scope: 'api' },
      { method: 'POST', path: '/admin/auth/login', scope: 'api' },
      { method: 'GET', path: '/admin/bookings', scope: 'api' },
      { method: 'GET', path: '/admin/bookings/:bookingId', scope: 'api' },
      { method: 'GET', path: '/admin/cities', scope: 'api' },
      { method: 'POST', path: '/admin/cities', scope: 'api' },
      { method: 'PUT', path: '/admin/cities/:cityId', scope: 'api' },
      { method: 'GET', path: '/admin/cities/:cityId/config', scope: 'api' },
      { method: 'POST', path: '/admin/cities/:cityId/config', scope: 'api' },
      { method: 'PUT', path: '/admin/cities/:cityId/config', scope: 'api' },
      { method: 'PUT', path: '/admin/cities/:cityId/status', scope: 'api' },
      { method: 'POST', path: '/admin/driver-documents/:documentId/approve', scope: 'api' },
      { method: 'POST', path: '/admin/driver-documents/:documentId/reject', scope: 'api' },
      { method: 'GET', path: '/admin/drivers', scope: 'api' },
      { method: 'GET', path: '/admin/drivers/:userId', scope: 'api' },
      { method: 'POST', path: '/admin/drivers/:userId/approve', scope: 'api' },
      { method: 'POST', path: '/admin/drivers/:userId/reject', scope: 'api' },
      { method: 'PUT', path: '/admin/reviews/:reviewId/moderate', scope: 'api' },
      { method: 'GET', path: '/admin/rides', scope: 'api' },
      { method: 'GET', path: '/admin/rides/:rideId', scope: 'api' },
      { method: 'GET', path: '/admin/service-areas', scope: 'api' },
      { method: 'POST', path: '/admin/service-areas', scope: 'api' },
      { method: 'POST', path: '/admin/service-areas/:areaId/activate', scope: 'api' },
      { method: 'POST', path: '/admin/service-areas/:areaId/retire', scope: 'api' },
      { method: 'GET', path: '/admin/settings/booking', scope: 'api' },
      { method: 'PUT', path: '/admin/settings/booking', scope: 'api' },
      { method: 'GET', path: '/admin/sos/alerts', scope: 'api' },
      { method: 'PUT', path: '/admin/sos/alerts/:alertId/escalate', scope: 'api' },
      { method: 'PUT', path: '/admin/sos/alerts/:alertId/resolve', scope: 'api' },
      { method: 'GET', path: '/admin/support/tickets', scope: 'api' },
      { method: 'GET', path: '/admin/support/tickets/:ticketId', scope: 'api' },
      { method: 'PUT', path: '/admin/support/tickets/:ticketId/assign', scope: 'api' },
      { method: 'POST', path: '/admin/support/tickets/:ticketId/messages', scope: 'api' },
      { method: 'PUT', path: '/admin/support/tickets/:ticketId/status', scope: 'api' },
      { method: 'POST', path: '/admin/vehicle-documents/:documentId/approve', scope: 'api' },
      { method: 'POST', path: '/admin/vehicle-documents/:documentId/reject', scope: 'api' },
      { method: 'GET', path: '/admin/vehicles', scope: 'api' },
      { method: 'GET', path: '/admin/vehicles/:vehicleId', scope: 'api' },
      { method: 'POST', path: '/admin/vehicles/:vehicleId/approve', scope: 'api' },
      { method: 'POST', path: '/admin/vehicles/:vehicleId/reject', scope: 'api' },
      { method: 'POST', path: '/auth/logout', scope: 'api' },
      { method: 'POST', path: '/auth/refresh-token', scope: 'api' },
      { method: 'POST', path: '/auth/send-otp', scope: 'api' },
      { method: 'POST', path: '/auth/verify-otp', scope: 'api' },
      { method: 'GET', path: '/bookings', scope: 'api' },
      { method: 'POST', path: '/bookings', scope: 'api' },
      { method: 'GET', path: '/bookings/:id', scope: 'api' },
      { method: 'PUT', path: '/bookings/:id/cancel', scope: 'api' },
      { method: 'POST', path: '/bookings/:id/pickup-otp', scope: 'api' },
      { method: 'GET', path: '/bookings/:id/tracking', scope: 'api' },
      { method: 'POST', path: '/bookings/quote', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/:id/accept', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/:id/cancel', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/:id/drop', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/:id/reject', scope: 'api' },
      { method: 'POST', path: '/driver/bookings/:id/verify-otp', scope: 'api' },
      { method: 'GET', path: '/driver/bookings/requests', scope: 'api' },
      { method: 'GET', path: '/driver/document-types', scope: 'api' },
      { method: 'GET', path: '/driver/documents', scope: 'api' },
      { method: 'POST', path: '/driver/documents', scope: 'api' },
      { method: 'POST', path: '/driver/payouts', scope: 'api' },
      { method: 'POST', path: '/driver/register', scope: 'api' },
      { method: 'GET', path: '/driver/rides', scope: 'api' },
      { method: 'POST', path: '/driver/rides', scope: 'api' },
      { method: 'DELETE', path: '/driver/rides/:rideId', scope: 'api' },
      { method: 'GET', path: '/driver/rides/:rideId', scope: 'api' },
      { method: 'PUT', path: '/driver/rides/:rideId', scope: 'api' },
      { method: 'POST', path: '/driver/rides/:rideId/end', scope: 'api' },
      { method: 'POST', path: '/driver/rides/:rideId/pause', scope: 'api' },
      { method: 'POST', path: '/driver/rides/:rideId/resume', scope: 'api' },
      { method: 'POST', path: '/driver/rides/:rideId/start', scope: 'api' },
      { method: 'POST', path: '/driver/rides/recurring', scope: 'api' },
      { method: 'GET', path: '/driver/vehicle-types', scope: 'api' },
      { method: 'GET', path: '/driver/vehicles', scope: 'api' },
      { method: 'POST', path: '/driver/vehicles', scope: 'api' },
      { method: 'GET', path: '/driver/vehicles/:vehicleId', scope: 'api' },
      { method: 'PUT', path: '/driver/vehicles/:vehicleId', scope: 'api' },
      { method: 'POST', path: '/driver/vehicles/:vehicleId/documents', scope: 'api' },
      { method: 'GET', path: '/driver/verification-status', scope: 'api' },
      { method: 'GET', path: '/driver/wallet', scope: 'api' },
      { method: 'GET', path: '/maps/autocomplete', scope: 'api' },
      { method: 'GET', path: '/maps/place/:placeId', scope: 'api' },
      { method: 'GET', path: '/maps/reverse-geocode', scope: 'api' },
      { method: 'POST', path: '/payments/webhook', scope: 'api' },
      { method: 'POST', path: '/reviews', scope: 'api' },
      { method: 'POST', path: '/rides/search', scope: 'api' },
      { method: 'GET', path: '/sos/alerts', scope: 'api' },
      { method: 'POST', path: '/sos/alerts', scope: 'api' },
      { method: 'GET', path: '/support/tickets', scope: 'api' },
      { method: 'POST', path: '/support/tickets', scope: 'api' },
      { method: 'GET', path: '/support/tickets/:ticketId', scope: 'api' },
      { method: 'POST', path: '/support/tickets/:ticketId/messages', scope: 'api' },
      { method: 'GET', path: '/users/:userId/reviews', scope: 'api' },
      { method: 'GET', path: '/users/me', scope: 'api' },
      { method: 'PUT', path: '/users/me', scope: 'api' },
      { method: 'PUT', path: '/users/me/language', scope: 'api' },
      { method: 'POST', path: '/wallet/topup/create-order', scope: 'api' },
      { method: 'POST', path: '/wallet/topup/verify', scope: 'api' },
      { method: 'GET', path: '/health', scope: 'root' },
      { method: 'GET', path: '/health/ready', scope: 'root' },
    ]);
  });

  it('lists every method of a route and every route of a router', () => {
    const routes = listRoutes([
      extra('api', (r) => {
        r.route('/bookings').get(ok).post(ok);
        r.put('/bookings/:id/cancel', ok);
      }),
    ]);
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /bookings',
      'POST /bookings',
      'PUT /bookings/:id/cancel',
    ]);
  });

  it('ignores router-level middleware', () => {
    const routes = listRoutes([
      extra('api', (r) => {
        r.use(ok);
        r.get('/x', ok);
      }),
    ]);
    expect(routes).toHaveLength(1);
  });

  it('fails closed on nested routers, which it cannot map exactly', () => {
    const nested = extra('api', (r) => {
      r.use('/child', Router().get('/hidden', ok));
    });
    expect(() => listRoutes([nested])).toThrow(/Nested routers are not supported/);
  });

  it('fails closed on non-string route paths', () => {
    const regexRoute = extra('api', (r) => {
      r.get(['/a', '/b'], ok);
    });
    expect(() => listRoutes([regexRoute])).toThrow(/Unsupported route path/);
  });

  it('converts Express params to OpenAPI templating', () => {
    expect(toOpenApiPath('/rides/:rideId/bookings/:id')).toBe('/rides/{rideId}/bookings/{id}');
    expect(toOpenApiPath('/health')).toBe('/health');
  });
});

describe('contract coverage', () => {
  it('passes for the real registry and the real openapi.yaml', () => {
    expect(checkRouteCoverage(listRoutes(baseRegistry()), loadOpenApiFile())).toEqual([]);
  });

  it('reads documented operations with their scope', () => {
    expect(documentedOperations(loadOpenApiFile())).toEqual([
      { method: 'GET', path: '/health', scope: 'root' },
      { method: 'GET', path: '/health/ready', scope: 'root' },
      { method: 'POST', path: '/auth/send-otp', scope: 'api' },
      { method: 'POST', path: '/auth/verify-otp', scope: 'api' },
      { method: 'POST', path: '/auth/refresh-token', scope: 'api' },
      { method: 'POST', path: '/auth/logout', scope: 'api' },
      { method: 'GET', path: '/users/me', scope: 'api' },
      { method: 'PUT', path: '/users/me', scope: 'api' },
      { method: 'PUT', path: '/users/me/language', scope: 'api' },
      { method: 'POST', path: '/driver/register', scope: 'api' },
      { method: 'GET', path: '/driver/verification-status', scope: 'api' },
      { method: 'GET', path: '/driver/document-types', scope: 'api' },
      { method: 'GET', path: '/driver/documents', scope: 'api' },
      { method: 'POST', path: '/driver/documents', scope: 'api' },
      { method: 'POST', path: '/admin/auth/login', scope: 'api' },
      { method: 'POST', path: '/admin/auth/change-password', scope: 'api' },
      { method: 'GET', path: '/admin/drivers', scope: 'api' },
      { method: 'GET', path: '/admin/drivers/{userId}', scope: 'api' },
      { method: 'POST', path: '/admin/drivers/{userId}/approve', scope: 'api' },
      { method: 'POST', path: '/admin/drivers/{userId}/reject', scope: 'api' },
      { method: 'POST', path: '/admin/driver-documents/{documentId}/approve', scope: 'api' },
      { method: 'POST', path: '/admin/driver-documents/{documentId}/reject', scope: 'api' },
      { method: 'GET', path: '/driver/vehicle-types', scope: 'api' },
      { method: 'GET', path: '/driver/vehicles', scope: 'api' },
      { method: 'POST', path: '/driver/vehicles', scope: 'api' },
      { method: 'GET', path: '/driver/vehicles/{vehicleId}', scope: 'api' },
      { method: 'PUT', path: '/driver/vehicles/{vehicleId}', scope: 'api' },
      { method: 'POST', path: '/driver/vehicles/{vehicleId}/documents', scope: 'api' },
      { method: 'GET', path: '/admin/vehicles', scope: 'api' },
      { method: 'GET', path: '/admin/vehicles/{vehicleId}', scope: 'api' },
      { method: 'POST', path: '/admin/vehicles/{vehicleId}/approve', scope: 'api' },
      { method: 'POST', path: '/admin/vehicles/{vehicleId}/reject', scope: 'api' },
      { method: 'POST', path: '/admin/vehicle-documents/{documentId}/approve', scope: 'api' },
      { method: 'POST', path: '/admin/vehicle-documents/{documentId}/reject', scope: 'api' },
      { method: 'GET', path: '/maps/autocomplete', scope: 'api' },
      { method: 'GET', path: '/maps/place/{placeId}', scope: 'api' },
      { method: 'GET', path: '/maps/reverse-geocode', scope: 'api' },
      { method: 'GET', path: '/driver/rides', scope: 'api' },
      { method: 'POST', path: '/driver/rides', scope: 'api' },
      { method: 'GET', path: '/driver/rides/{rideId}', scope: 'api' },
      { method: 'PUT', path: '/driver/rides/{rideId}', scope: 'api' },
      { method: 'DELETE', path: '/driver/rides/{rideId}', scope: 'api' },
      { method: 'POST', path: '/driver/rides/{rideId}/pause', scope: 'api' },
      { method: 'POST', path: '/driver/rides/{rideId}/resume', scope: 'api' },
      { method: 'POST', path: '/driver/rides/{rideId}/start', scope: 'api' },
      { method: 'POST', path: '/driver/rides/{rideId}/end', scope: 'api' },
      { method: 'POST', path: '/driver/rides/recurring', scope: 'api' },
      { method: 'POST', path: '/rides/search', scope: 'api' },
      { method: 'POST', path: '/wallet/topup/create-order', scope: 'api' },
      { method: 'POST', path: '/wallet/topup/verify', scope: 'api' },
      { method: 'POST', path: '/payments/webhook', scope: 'api' },
      { method: 'POST', path: '/bookings/quote', scope: 'api' },
      { method: 'GET', path: '/bookings', scope: 'api' },
      { method: 'POST', path: '/bookings', scope: 'api' },
      { method: 'GET', path: '/bookings/{id}', scope: 'api' },
      { method: 'GET', path: '/driver/bookings/requests', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/{id}/accept', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/{id}/reject', scope: 'api' },
      { method: 'PUT', path: '/bookings/{id}/cancel', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/{id}/cancel', scope: 'api' },
      { method: 'POST', path: '/bookings/{id}/pickup-otp', scope: 'api' },
      { method: 'POST', path: '/driver/bookings/{id}/verify-otp', scope: 'api' },
      { method: 'PUT', path: '/driver/bookings/{id}/drop', scope: 'api' },
      { method: 'GET', path: '/driver/wallet', scope: 'api' },
      { method: 'POST', path: '/driver/payouts', scope: 'api' },
      { method: 'GET', path: '/bookings/{id}/tracking', scope: 'api' },
      { method: 'POST', path: '/reviews', scope: 'api' },
      { method: 'GET', path: '/users/{userId}/reviews', scope: 'api' },
      { method: 'GET', path: '/support/tickets', scope: 'api' },
      { method: 'POST', path: '/support/tickets', scope: 'api' },
      { method: 'GET', path: '/support/tickets/{ticketId}', scope: 'api' },
      { method: 'POST', path: '/support/tickets/{ticketId}/messages', scope: 'api' },
      { method: 'GET', path: '/admin/support/tickets', scope: 'api' },
      { method: 'PUT', path: '/admin/support/tickets/{ticketId}/assign', scope: 'api' },
      { method: 'PUT', path: '/admin/support/tickets/{ticketId}/status', scope: 'api' },
      { method: 'POST', path: '/admin/support/tickets/{ticketId}/messages', scope: 'api' },
      { method: 'GET', path: '/sos/alerts', scope: 'api' },
      { method: 'POST', path: '/sos/alerts', scope: 'api' },
      { method: 'GET', path: '/admin/sos/alerts', scope: 'api' },
      { method: 'PUT', path: '/admin/sos/alerts/{alertId}/escalate', scope: 'api' },
      { method: 'PUT', path: '/admin/sos/alerts/{alertId}/resolve', scope: 'api' },
      { method: 'GET', path: '/admin/cities', scope: 'api' },
      { method: 'POST', path: '/admin/cities', scope: 'api' },
      { method: 'PUT', path: '/admin/cities/{cityId}', scope: 'api' },
      { method: 'PUT', path: '/admin/cities/{cityId}/status', scope: 'api' },
      { method: 'GET', path: '/admin/service-areas', scope: 'api' },
      { method: 'POST', path: '/admin/service-areas', scope: 'api' },
      { method: 'POST', path: '/admin/service-areas/{areaId}/activate', scope: 'api' },
      { method: 'POST', path: '/admin/service-areas/{areaId}/retire', scope: 'api' },
      { method: 'GET', path: '/admin/cities/{cityId}/config', scope: 'api' },
      { method: 'PUT', path: '/admin/cities/{cityId}/config', scope: 'api' },
      { method: 'POST', path: '/admin/cities/{cityId}/config', scope: 'api' },
      { method: 'GET', path: '/admin/settings/booking', scope: 'api' },
      { method: 'PUT', path: '/admin/settings/booking', scope: 'api' },
      { method: 'GET', path: '/admin/rides', scope: 'api' },
      { method: 'GET', path: '/admin/rides/{rideId}', scope: 'api' },
      { method: 'GET', path: '/admin/bookings', scope: 'api' },
      { method: 'GET', path: '/admin/bookings/{bookingId}', scope: 'api' },
      { method: 'PUT', path: '/admin/reviews/{reviewId}/moderate', scope: 'api' },
      { method: 'GET', path: '/admin/support/tickets/{ticketId}', scope: 'api' },
    ]);
  });

  it('FAILS for a registered route that is not documented', () => {
    const routes = listRoutes([
      ...baseRegistry(),
      extra('api', (r) => r.post('/undocumented-example', ok)),
    ]);
    expect(checkRouteCoverage(routes, loadOpenApiFile())).toEqual([
      'Undocumented route: POST /api/v1/undocumented-example is registered but missing from openapi.yaml',
    ]);
  });

  it('FAILS for an undocumented HTTP method on a documented path', () => {
    const routes = listRoutes([...baseRegistry(), extra('root', (r) => r.delete('/health', ok))]);
    expect(checkRouteCoverage(routes, loadOpenApiFile())).toEqual([
      'Undocumented route: DELETE /health is registered but missing from openapi.yaml',
    ]);
  });

  it('matches parameterised routes against {param} paths', () => {
    const document = doc();
    document['paths']['/bookings/{id}'] = {
      get: { operationId: 'getBooking', summary: 'x', tags: ['Bookings'], responses: { 200: {} } },
    };
    const routes = listRoutes([extra('api', (r) => r.get('/bookings/:id', ok))]);
    const problems = checkRouteCoverage(routes, document);
    expect(problems).toEqual([
      'Stale documentation: DELETE /api/v1/driver/rides/{rideId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/bookings is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/bookings/{bookingId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/cities is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/cities/{cityId}/config is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/drivers is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/drivers/{userId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/rides is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/rides/{rideId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/service-areas is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/settings/booking is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/sos/alerts is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/support/tickets is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/support/tickets/{ticketId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/vehicles is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/admin/vehicles/{vehicleId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/bookings is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/bookings/{id}/tracking is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/bookings/requests is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/document-types is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/documents is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/rides is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/rides/{rideId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/vehicle-types is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/vehicles is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/vehicles/{vehicleId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/verification-status is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/driver/wallet is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/maps/autocomplete is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/maps/place/{placeId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/maps/reverse-geocode is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/sos/alerts is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/support/tickets is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/support/tickets/{ticketId} is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/users/me is in openapi.yaml but no route implements it',
      'Stale documentation: GET /api/v1/users/{userId}/reviews is in openapi.yaml but no route implements it',
      'Stale documentation: GET /health is in openapi.yaml but no route implements it',
      'Stale documentation: GET /health/ready is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/auth/change-password is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/auth/login is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/cities is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/cities/{cityId}/config is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/driver-documents/{documentId}/approve is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/driver-documents/{documentId}/reject is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/drivers/{userId}/approve is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/drivers/{userId}/reject is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/service-areas is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/service-areas/{areaId}/activate is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/service-areas/{areaId}/retire is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/support/tickets/{ticketId}/messages is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/vehicle-documents/{documentId}/approve is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/vehicle-documents/{documentId}/reject is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/vehicles/{vehicleId}/approve is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/admin/vehicles/{vehicleId}/reject is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/auth/logout is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/auth/refresh-token is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/auth/send-otp is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/auth/verify-otp is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/bookings is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/bookings/quote is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/bookings/{id}/pickup-otp is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/bookings/{id}/verify-otp is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/documents is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/payouts is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/register is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/rides is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/rides/recurring is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/rides/{rideId}/end is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/rides/{rideId}/pause is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/rides/{rideId}/resume is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/rides/{rideId}/start is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/vehicles is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/driver/vehicles/{vehicleId}/documents is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/payments/webhook is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/reviews is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/rides/search is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/sos/alerts is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/support/tickets is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/support/tickets/{ticketId}/messages is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/wallet/topup/create-order is in openapi.yaml but no route implements it',
      'Stale documentation: POST /api/v1/wallet/topup/verify is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/cities/{cityId} is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/cities/{cityId}/config is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/cities/{cityId}/status is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/reviews/{reviewId}/moderate is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/settings/booking is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/sos/alerts/{alertId}/escalate is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/sos/alerts/{alertId}/resolve is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/support/tickets/{ticketId}/assign is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/admin/support/tickets/{ticketId}/status is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/bookings/{id}/cancel is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/driver/bookings/{id}/accept is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/driver/bookings/{id}/cancel is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/driver/bookings/{id}/drop is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/driver/bookings/{id}/reject is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/driver/rides/{rideId} is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/driver/vehicles/{vehicleId} is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/users/me is in openapi.yaml but no route implements it',
      'Stale documentation: PUT /api/v1/users/me/language is in openapi.yaml but no route implements it',
    ]);
  });

  it('FAILS for documentation that no route implements', () => {
    const document = doc();
    document['paths']['/wallet'] = {
      get: { operationId: 'getWallet', summary: 'x', tags: ['Wallet'], responses: { 200: {} } },
    };
    expect(checkRouteCoverage(listRoutes(baseRegistry()), document)).toEqual([
      'Stale documentation: GET /api/v1/wallet is in openapi.yaml but no route implements it',
    ]);
  });

  it('treats the same path in a different scope as a mismatch', () => {
    const routes = listRoutes([extra('api', (r) => r.get('/health', ok))]);
    const problems = checkRouteCoverage(routes, loadOpenApiFile());
    expect(problems).toContain(
      'Undocumented route: GET /api/v1/health is registered but missing from openapi.yaml',
    );
    expect(problems).toContain(
      'Stale documentation: GET /health is in openapi.yaml but no route implements it',
    );
  });
});

describe('mounting', () => {
  it('normalises the API prefix', () => {
    expect(['api/v1', '/api/v1', '/api/v1/', 'api/v1//'].map(normalizePrefix)).toEqual(
      Array(4).fill('/api/v1'),
    );
  });

  it('mounts api routers under the prefix and root routers at /', async () => {
    const app = express();
    mountRoutes(
      app,
      [extra('api', (r) => r.get('/ping', ok)), extra('root', (r) => r.get('/probe', ok))],
      'api/v1',
    );
    expect((await request(app).get('/api/v1/ping')).status).toBe(200);
    expect((await request(app).get('/ping')).status).toBe(404);
    expect((await request(app).get('/probe')).status).toBe(200);
    expect((await request(app).get('/api/v1/probe')).status).toBe(404);
  });

  it('every inventory route is really served by the application (no 404)', async () => {
    const app = createTestApp({
      readinessChecks: [{ name: 'mongodb', check: () => Promise.resolve({ ready: true }) }],
    });
    const prefix = '/api/v1';
    for (const route of listRoutes(baseRegistry())) {
      const url = route.scope === 'api' ? `${prefix}${route.path}` : route.path;
      const res = await request(app)[route.method.toLowerCase() as 'get' | 'post'](url);
      // Only existence matters here: a registered route must never answer 404.
      expect([route.method, url, res.status === 404]).toEqual([route.method, url, false]);
    }
  });
});
