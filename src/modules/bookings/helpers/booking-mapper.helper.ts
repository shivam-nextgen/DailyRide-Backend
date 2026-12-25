import type {
  BookingDto,
  BookingQuoteDto,
  WalletPrecondition,
} from '../interfaces/bookings.interface.js';
import type { BookingQuoteDocument } from '../models/booking-quote.model.js';
import type { BookingDocument } from '../models/booking.model.js';

/** Serializes a persisted `BookingDocument` into a public `BookingDto` (never exposing `rideOtpHash`). */
export function toBookingDto(doc: BookingDocument): BookingDto {
  return {
    id: doc._id.toHexString(),
    bookingCode: doc.bookingCode,
    rideId: doc.rideId.toHexString(),
    driverId: doc.driverId.toHexString(),
    passengerId: doc.passengerId.toHexString(),
    quoteId: doc.quoteId.toHexString(),
    routeVersion: doc.routeVersion,
    seats: doc.seats,
    pickup: {
      address: doc.pickup.address,
      location: [...doc.pickup.location.coordinates],
      snappedLocation: [...doc.pickup.snappedLocation.coordinates],
      routeFraction: doc.pickup.routeFraction,
      offsetMeters: doc.pickup.offsetMeters,
    },
    drop: {
      address: doc.drop.address,
      location: [...doc.drop.location.coordinates],
      snappedLocation: [...doc.drop.snappedLocation.coordinates],
      routeFraction: doc.drop.routeFraction,
      offsetMeters: doc.drop.offsetMeters,
    },
    segmentDistanceMeters: doc.segmentDistanceMeters,
    segmentIndexes: [...doc.segmentIndexes],
    fareSnapshot: {
      ...doc.fareSnapshot,
      calculatedAt: doc.fareSnapshot.calculatedAt.toISOString(),
    },
    walletHoldId: doc.walletHoldId.toHexString(),
    capacityReservationId: doc.capacityReservationId.toHexString(),
    paymentStatus: doc.paymentStatus,
    status: doc.status,
    cancellationFeePaise: doc.cancellationFeePaise,
    refundPaise: doc.refundPaise,
    expiresAt: doc.expiresAt ? doc.expiresAt.toISOString() : null,
    completedAt: doc.completedAt ? doc.completedAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

/** Serializes a `BookingQuoteDocument` alongside live availability and wallet requirement checks. */
export function toBookingQuoteDto(
  doc: BookingQuoteDocument,
  availableSeatsOnSegment: number,
  walletRequirement: WalletPrecondition,
): BookingQuoteDto {
  return {
    id: doc._id.toHexString(),
    passengerId: doc.passengerId.toHexString(),
    rideId: doc.rideId.toHexString(),
    driverId: doc.driverId.toHexString(),
    routeVersion: doc.routeVersion,
    seats: doc.seats,
    pickup: {
      address: doc.pickup.address,
      location: [...doc.pickup.location.coordinates],
      snappedLocation: [...doc.pickup.snappedLocation.coordinates],
      routeFraction: doc.pickup.routeFraction,
      offsetMeters: doc.pickup.offsetMeters,
    },
    drop: {
      address: doc.drop.address,
      location: [...doc.drop.location.coordinates],
      snappedLocation: [...doc.drop.snappedLocation.coordinates],
      routeFraction: doc.drop.routeFraction,
      offsetMeters: doc.drop.offsetMeters,
    },
    segmentDistanceMeters: doc.segmentDistanceMeters,
    segmentIndexes: [...doc.segmentIndexes],
    availableSeatsOnSegment,
    fareSnapshot: {
      ...doc.fareSnapshot,
      calculatedAt: doc.fareSnapshot.calculatedAt.toISOString(),
    },
    walletRequirement,
    expiresAt: doc.expiresAt.toISOString(),
    createdAt: doc.createdAt.toISOString(),
  };
}
