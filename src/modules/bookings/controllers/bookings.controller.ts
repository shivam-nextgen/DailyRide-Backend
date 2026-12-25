import type { RequestHandler } from 'express';
import { getAuthenticatedUserId } from '@/middlewares/index.js';
import type { CancelRideBody } from '@/modules/rides/index.js';
import type { PageQuery } from '@/utils/pagination.js';
import { successBody } from '@/utils/response.js';
import type { BookingsRouterDependencies } from '../interfaces/bookings.interface.js';
import type {
  CreateBookingBody,
  CreateBookingQuoteBody,
  DropBookingBody,
  ListBookingsQuery,
  RejectBookingBody,
  VerifyPickupOtpBody,
} from '../validations/bookings.validation.js';

/** HTTP controller adapters for passenger and driver booking lifecycle endpoints. */
export interface BookingsController {
  getBookingTracking: RequestHandler;
  completeDrop: RequestHandler;
  issuePickupOtp: RequestHandler;
  verifyPickupOtp: RequestHandler;
  driverCancelBooking: RequestHandler;
  passengerCancelBooking: RequestHandler;
  listDriverRequests: RequestHandler;
  acceptBooking: RequestHandler;
  rejectBooking: RequestHandler;
  createBooking: RequestHandler;
  listPassengerBookings: RequestHandler;
  getPassengerBooking: RequestHandler;
  createBookingQuote: RequestHandler;
}

/** Creates the HTTP controller adapter delegating booking endpoints to booking domain services. */
export function createBookingsController({
  quotes,
  bookings,
  approvals,
  passengerCancellations,
  driverCancellations,
  pickupVerification,
  completion,
  trackingAuth,
}: Omit<BookingsRouterDependencies, 'authenticate'>): BookingsController {
  return {
    async getBookingTracking(req, res) {
      const tracking = await trackingAuth.getBookingTracking({
        passengerId: getAuthenticatedUserId(req),
        bookingId: req.params['id'] as string,
      });
      res.status(200).json(successBody(tracking, 'OK'));
    },

    async completeDrop(req, res) {
      const body = req.body as DropBookingBody;
      const result = await completion.completeDrop({
        driverId: getAuthenticatedUserId(req),
        bookingId: req.params['id'] as string,
        actualDistanceMeters: body.actual_distance_meters,
      });
      res
        .status(200)
        .json(successBody(result, result.replayed ? 'Booking already completed' : 'Drop recorded'));
    },

    async issuePickupOtp(req, res) {
      const result = await pickupVerification.issueOtp({
        passengerId: getAuthenticatedUserId(req),
        bookingId: req.params['id'] as string,
      });
      res.status(200).json(successBody(result, 'Pickup OTP generated'));
    },

    async verifyPickupOtp(req, res) {
      const { otp } = req.body as VerifyPickupOtpBody;
      const result = await pickupVerification.verifyOtp({
        driverId: getAuthenticatedUserId(req),
        bookingId: req.params['id'] as string,
        otp,
      });
      res
        .status(200)
        .json(successBody(result, result.replayed ? 'Pickup already verified' : 'Pickup verified'));
    },

    async driverCancelBooking(req, res) {
      const { reason } = req.body as CancelRideBody;
      const result = await driverCancellations.cancelBooking({
        driverId: getAuthenticatedUserId(req),
        bookingId: req.params['id'] as string,
        reason,
      });
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already cancelled' : 'Booking cancelled'),
        );
    },

    async passengerCancelBooking(req, res) {
      const { reason } = req.body as RejectBookingBody;
      const result = await passengerCancellations.cancel({
        passengerId: getAuthenticatedUserId(req),
        bookingId: req.params['id'] as string,
        reason,
      });
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already cancelled' : 'Booking cancelled'),
        );
    },

    async listDriverRequests(req, res) {
      const page = req.query as unknown as PageQuery;
      const result = await approvals.listDriverRequests(getAuthenticatedUserId(req), page);
      res.status(200).json(successBody(result, 'OK'));
    },

    async acceptBooking(req, res) {
      const result = await approvals.acceptBooking(
        getAuthenticatedUserId(req),
        req.params['id'] as string,
      );
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already confirmed' : 'Booking accepted'),
        );
    },

    async rejectBooking(req, res) {
      const { reason } = req.body as RejectBookingBody;
      const result = await approvals.rejectBooking(
        getAuthenticatedUserId(req),
        req.params['id'] as string,
        reason,
      );
      res
        .status(200)
        .json(
          successBody(result, result.replayed ? 'Booking already rejected' : 'Booking rejected'),
        );
    },

    async createBooking(req, res) {
      const body = req.body as CreateBookingBody;
      const result = await bookings.createBooking({
        passengerId: getAuthenticatedUserId(req),
        quoteId: body.quote_id,
        idempotencyKey: body.idempotency_key,
      });
      res
        .status(result.replayed ? 200 : 201)
        .json(successBody(result, result.replayed ? 'Booking replayed' : 'Booking created'));
    },

    async listPassengerBookings(req, res) {
      const { status, page, limit } = req.query as unknown as ListBookingsQuery;
      const result = await bookings.listMine(getAuthenticatedUserId(req), {
        status,
        page: { page, limit },
      });
      res.status(200).json(successBody(result, 'OK'));
    },

    async getPassengerBooking(req, res) {
      const booking = await bookings.getMine(
        getAuthenticatedUserId(req),
        req.params['id'] as string,
      );
      res.status(200).json(successBody(booking, 'OK'));
    },

    async createBookingQuote(req, res) {
      const body = req.body as CreateBookingQuoteBody;
      const quote = await quotes.createQuote({
        passengerId: getAuthenticatedUserId(req),
        rideId: body.ride_id,
        pickup: body.pickup,
        drop: body.drop,
        seats: body.seats,
      });
      res.status(200).json(successBody(quote, 'Quote ready'));
    },
  };
}
