import { Router } from 'express';
import { requireUserRole, validate } from '@/middlewares/index.js';
import { pageQuerySchema } from '@/utils/pagination.js';
import { createBookingsController } from '../controllers/bookings.controller.js';
import type { BookingsRouterDependencies } from '../interfaces/bookings.interface.js';
import {
  bookingParamsSchema,
  createBookingBodySchema,
  createBookingQuoteBodySchema,
  driverCancelBookingBodySchema,
  dropBookingBodySchema,
  listBookingsQuerySchema,
  rejectBookingBodySchema,
  verifyPickupOtpBodySchema,
} from '../validations/bookings.validation.js';

/**
 * Flat Express router for passenger booking quotes, creation, OTP verification, cancellations,
 * driver approvals, drop completion, and passenger live tracking lookup.
 */
export function createBookingsRouter({
  quotes,
  bookings,
  approvals,
  passengerCancellations,
  driverCancellations,
  pickupVerification,
  completion,
  trackingAuth,
  authenticate,
}: BookingsRouterDependencies): Router {
  const router = Router();
  const controller = createBookingsController({
    quotes,
    bookings,
    approvals,
    passengerCancellations,
    driverCancellations,
    pickupVerification,
    completion,
    trackingAuth,
  });
  const passengersOnly = requireUserRole('passenger');
  const driversOnly = requireUserRole('driver');

  router.get(
    '/bookings/:id/tracking',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema }),
    controller.getBookingTracking,
  );

  router.put(
    '/driver/bookings/:id/drop',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: dropBookingBodySchema }),
    controller.completeDrop,
  );

  router.post(
    '/bookings/:id/pickup-otp',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema }),
    controller.issuePickupOtp,
  );

  router.post(
    '/driver/bookings/:id/verify-otp',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: verifyPickupOtpBodySchema }),
    controller.verifyPickupOtp,
  );

  router.put(
    '/driver/bookings/:id/cancel',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: driverCancelBookingBodySchema }),
    controller.driverCancelBooking,
  );

  router.put(
    '/bookings/:id/cancel',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema, body: rejectBookingBodySchema }),
    controller.passengerCancelBooking,
  );

  router.get(
    '/driver/bookings/requests',
    authenticate,
    driversOnly,
    validate({ query: pageQuerySchema }),
    controller.listDriverRequests,
  );

  router.put(
    '/driver/bookings/:id/accept',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema }),
    controller.acceptBooking,
  );

  router.put(
    '/driver/bookings/:id/reject',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: rejectBookingBodySchema }),
    controller.rejectBooking,
  );

  router.post(
    '/bookings',
    authenticate,
    passengersOnly,
    validate({ body: createBookingBodySchema }),
    controller.createBooking,
  );

  router.get(
    '/bookings',
    authenticate,
    passengersOnly,
    validate({ query: listBookingsQuerySchema }),
    controller.listPassengerBookings,
  );

  router.get(
    '/bookings/:id',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema }),
    controller.getPassengerBooking,
  );

  router.post(
    '/bookings/quote',
    authenticate,
    passengersOnly,
    validate({ body: createBookingQuoteBodySchema }),
    controller.createBookingQuote,
  );

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database. */
export function inertBookingsDependencies(): BookingsRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert bookings dependencies cannot handle requests');
  };
  return {
    quotes: { createQuote: unavailable, getOwnedQuote: unavailable },
    bookings: { createBooking: unavailable, getMine: unavailable, listMine: unavailable },
    approvals: {
      listDriverRequests: unavailable,
      acceptBooking: unavailable,
      rejectBooking: unavailable,
      expirePendingBookings: unavailable,
    },
    passengerCancellations: { cancel: unavailable },
    driverCancellations: { cancelBooking: unavailable, cancelRideBookings: unavailable },
    pickupVerification: { issueOtp: unavailable, verifyOtp: unavailable },
    completion: { completeDrop: unavailable },
    trackingAuth: { getBookingTracking: unavailable },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert bookings dependencies cannot handle requests'));
    },
  };
}
