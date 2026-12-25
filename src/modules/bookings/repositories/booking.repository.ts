import { Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { RideModel, type RideDocument } from '@/modules/rides/index.js';
import { toSkipLimit } from '@/utils/pagination.js';
import type {
  BookingQuoteRepository,
  BookingRepository,
} from '../interfaces/bookings.interface.js';
import { BookingQuoteModel, type BookingQuoteDocument } from '../models/booking-quote.model.js';
import { BookingModel, type BookingDocument } from '../models/booking.model.js';

/** Creates the Mongoose-backed repository for ephemeral booking quotes. */
export function createBookingQuoteRepository(): BookingQuoteRepository {
  return {
    async findRideById(rideId) {
      return RideModel.findById(rideId).lean<RideDocument>().exec();
    },

    async createQuote(doc) {
      const created = await BookingQuoteModel.create(doc);
      return created.toObject() as unknown as BookingQuoteDocument;
    },

    async findOwnedQuoteById(passengerId, quoteId) {
      return BookingQuoteModel.findOne({
        _id: new Types.ObjectId(quoteId),
        passengerId: new Types.ObjectId(passengerId),
      })
        .lean<BookingQuoteDocument>()
        .exec();
    },
  };
}

/** Creates the Mongoose-backed repository for transactional booking creation and passenger lookups. */
export function createBookingRepository(): BookingRepository {
  return {
    runInTransaction,

    async findByIdempotencyKey(idempotencyKey, session) {
      return BookingModel.findOne({ idempotencyKey })
        .session(session ?? null)
        .lean<BookingDocument>()
        .exec();
    },

    async findRideById(rideId, session) {
      return RideModel.findById(rideId).session(session).lean<RideDocument>().exec();
    },

    async createBooking(doc, session) {
      const [created] = await BookingModel.create([doc], { session });
      if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to persist booking');
      return created.toObject() as unknown as BookingDocument;
    },

    async findOwnedById(passengerId, bookingId) {
      return BookingModel.findOne({
        _id: new Types.ObjectId(bookingId),
        passengerId: new Types.ObjectId(passengerId),
      })
        .lean<BookingDocument>()
        .exec();
    },

    async listByPassenger({ passengerId, status, page }) {
      const filter: Record<string, unknown> = { passengerId: new Types.ObjectId(passengerId) };
      if (status) filter['status'] = status;
      const { skip, limit } = toSkipLimit(page);
      const [docs, total] = await Promise.all([
        BookingModel.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .lean<BookingDocument[]>()
          .exec(),
        BookingModel.countDocuments(filter).exec(),
      ]);
      return { docs, total };
    },
  };
}
