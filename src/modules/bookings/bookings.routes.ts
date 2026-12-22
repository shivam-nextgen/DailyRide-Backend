import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import { pageQuerySchema, type PageQuery } from '../../utils/pagination.js';
import type { TrackingAuthService } from '../tracking/tracking-auth.service.js';
import type { BookingApprovalService } from './booking-approval.service.js';
import type { BookingQuoteService } from './booking-quote.service.js';
import { cancelRideBodySchema, type CancelRideBody } from '../rides/ride.validation.js';
import type { BookingService } from './booking.service.js';
import type { DriverCancellationService } from './driver-cancellation.service.js';
import type { PassengerCancellationService } from './passenger-cancellation.service.js';
import type { BookingCompletionService } from './booking-completion.service.js';
import type { PickupVerificationService } from './pickup-verification.service.js';
import {
  bookingParamsSchema,
  createBookingBodySchema,
  createBookingQuoteBodySchema,
  dropBookingBodySchema,
  listBookingsQuerySchema,
  rejectBookingBodySchema,
  verifyPickupOtpBodySchema,
  type CreateBookingBody,
  type CreateBookingQuoteBody,
  type DropBookingBody,
  type ListBookingsQuery,
  type RejectBookingBody,
  type VerifyPickupOtpBody,
} from './bookings.validation.js';

export interface BookingsRouterDependencies {
  quotes: BookingQuoteService;
  bookings: BookingService;
  approvals: BookingApprovalService;
  passengerCancellations: PassengerCancellationService;
  driverCancellations: DriverCancellationService;
  pickupVerification: PickupVerificationService;
  completion: BookingCompletionService;
  trackingAuth: Pick<TrackingAuthService, 'getBookingTracking'>;
  authenticate: RequestHandler;
}

function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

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
  const passengersOnly = requireUserRole('passenger');
  const driversOnly = requireUserRole('driver');

  router.get(
    '/bookings/:id/tracking',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema }),
    async (req, res) => {
      const tracking = await trackingAuth.getBookingTracking({
        passengerId: currentUserId(req.auth),
        bookingId: req.params['id'] as string,
      });
      res.status(200).json(successBody(tracking, 'OK'));
    },
  );

  router.put(
    '/driver/bookings/:id/drop',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: dropBookingBodySchema }),
    async (req, res) => {
      const body = req.body as DropBookingBody;
      const result = await completion.completeDrop({
        driverId: currentUserId(req.auth),
        bookingId: req.params['id'] as string,
        actualDistanceMeters: body.actual_distance_meters,
      });
      res
        .status(200)
        .json(successBody(result, result.replayed ? 'Booking already completed' : 'Drop recorded'));
    },
  );

  router.post(
    '/bookings/:id/pickup-otp',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema }),
    async (req, res) => {
      const result = await pickupVerification.issueOtp({
        passengerId: currentUserId(req.auth),
        bookingId: req.params['id'] as string,
      });
      res.status(200).json(successBody(result, 'Pickup OTP generated'));
    },
  );

  router.post(
    '/driver/bookings/:id/verify-otp',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: verifyPickupOtpBodySchema }),
    async (req, res) => {
      const { otp } = req.body as VerifyPickupOtpBody;
      const result = await pickupVerification.verifyOtp({
        driverId: currentUserId(req.auth),
        bookingId: req.params['id'] as string,
        otp,
      });
      res
        .status(200)
        .json(successBody(result, result.replayed ? 'Pickup already verified' : 'Pickup verified'));
    },
  );

  router.put(
    '/driver/bookings/:id/cancel',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: cancelRideBodySchema }),
    async (req, res) => {
      const { reason } = req.body as CancelRideBody;
      const result = await driverCancellations.cancelBooking({
        driverId: currentUserId(req.auth),
        bookingId: req.params['id'] as string,
        reason,
      });
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already cancelled' : 'Booking cancelled'),
        );
    },
  );

  router.put(
    '/bookings/:id/cancel',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema, body: rejectBookingBodySchema }),
    async (req, res) => {
      const { reason } = req.body as RejectBookingBody;
      const result = await passengerCancellations.cancel({
        passengerId: currentUserId(req.auth),
        bookingId: req.params['id'] as string,
        reason,
      });
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already cancelled' : 'Booking cancelled'),
        );
    },
  );

  router.get(
    '/driver/bookings/requests',
    authenticate,
    driversOnly,
    validate({ query: pageQuerySchema }),
    async (req, res) => {
      const page = req.query as unknown as PageQuery;
      const result = await approvals.listDriverRequests(currentUserId(req.auth), page);
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  router.put(
    '/driver/bookings/:id/accept',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema }),
    async (req, res) => {
      const result = await approvals.acceptBooking(
        currentUserId(req.auth),
        req.params['id'] as string,
      );
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already confirmed' : 'Booking accepted'),
        );
    },
  );

  router.put(
    '/driver/bookings/:id/reject',
    authenticate,
    driversOnly,
    validate({ params: bookingParamsSchema, body: rejectBookingBodySchema }),
    async (req, res) => {
      const { reason } = req.body as RejectBookingBody;
      const result = await approvals.rejectBooking(
        currentUserId(req.auth),
        req.params['id'] as string,
        reason,
      );
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already rejected' : 'Booking rejected'),
        );
    },
  );

  router.post(
    '/bookings',
    authenticate,
    passengersOnly,
    validate({ body: createBookingBodySchema }),
    async (req, res) => {
      const body = req.body as CreateBookingBody;
      const result = await bookings.createBooking({
        passengerId: currentUserId(req.auth),
        quoteId: body.quote_id,
        idempotencyKey: body.idempotency_key,
      });
      res
        .status(result.replayed ? 200 : 201)
        .json(successBody(result, result.replayed ? 'Booking replayed' : 'Booking created'));
    },
  );

  router.get(
    '/bookings',
    authenticate,
    passengersOnly,
    validate({ query: listBookingsQuerySchema }),
    async (req, res) => {
      const { status, page, limit } = req.query as unknown as ListBookingsQuery;
      const result = await bookings.listMine(currentUserId(req.auth), {
        status,
        page: { page, limit },
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  router.get(
    '/bookings/:id',
    authenticate,
    passengersOnly,
    validate({ params: bookingParamsSchema }),
    async (req, res) => {
      const booking = await bookings.getMine(currentUserId(req.auth), req.params['id'] as string);
      res.status(200).json(successBody(booking, 'OK'));
    },
  );

  router.post(
    '/bookings/quote',
    authenticate,
    passengersOnly,
    validate({ body: createBookingQuoteBodySchema }),
    async (req, res) => {
      const body = req.body as CreateBookingQuoteBody;
      const quote = await quotes.createQuote({
        passengerId: currentUserId(req.auth),
        rideId: body.ride_id,
        pickup: body.pickup,
        drop: body.drop,
        seats: body.seats,
      });
      res.status(200).json(successBody(quote, 'Quote ready'));
    },
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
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
