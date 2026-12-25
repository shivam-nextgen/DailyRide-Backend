import { Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import type { Currency, WalletStatus } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import type { LngLat } from '../../utils/route-geometry.js';
import type { CapacityService } from '../capacity/capacity.service.js';
import { calculateSegmentFareQuote } from '../rides/fare-quote.js';
import { RideModel, type RideDocument } from '../rides/ride.model.js';
import { matchPickupDropToRoute } from '../rides/route-matching.js';
import { projectSegmentAvailability } from '../rides/search-availability.service.js';
import type { WalletService } from '../wallet/wallet.service.js';
import {
  BookingQuoteModel,
  type BookingQuote,
  type BookingQuoteDocument,
} from './booking-quote.model.js';

/** Ephemeral validity window of a booking quote (5 minutes). */
export const QUOTE_TTL_SECONDS = 300;

export type WalletPreconditionReason =
  'ok' | 'insufficient_balance' | 'wallet_frozen' | 'wallet_closed';

export interface WalletPrecondition {
  walletStatus: WalletStatus | 'missing';
  availableBalancePaise: number;
  estimatedFarePaise: number;
  shortfallPaise: number;
  canBook: boolean;
  reason: WalletPreconditionReason;
}

export interface BookingQuoteView {
  id: string;
  passengerId: string;
  rideId: string;
  driverId: string;
  routeVersion: number;
  seats: number;
  pickup: {
    address: string;
    location: [number, number];
    snappedLocation: [number, number];
    routeFraction: number;
    offsetMeters: number;
  };
  drop: {
    address: string;
    location: [number, number];
    snappedLocation: [number, number];
    routeFraction: number;
    offsetMeters: number;
  };
  segmentDistanceMeters: number;
  segmentIndexes: number[];
  availableSeatsOnSegment: number;
  fareSnapshot: {
    fullRoutePricePerSeatPaise: number;
    segmentFraction: number;
    rawFarePaise: number;
    minimumFarePaise: number;
    minimumFareApplied: boolean;
    farePaise: number;
    commissionBasisPoints: number;
    commissionPercent: number;
    commissionPaise: number;
    taxPaise: number;
    driverEarningPaise: number;
    totalPassengerPayablePaise: number;
    currency: Currency;
    cityConfigVersion: number;
    pricingVersion: number;
    calculatedAt: string;
  };
  walletRequirement: WalletPrecondition;
  expiresAt: string;
  createdAt: string;
}

export interface CreateBookingQuoteInput {
  passengerId: string;
  rideId: string;
  pickup: { address: string; location: LngLat };
  drop: { address: string; location: LngLat };
  seats: number;
}

export interface BookingQuoteStore {
  findRideById(rideId: string): Promise<RideDocument | null>;
  createQuote(doc: BookingQuote): Promise<BookingQuoteDocument>;
  findOwnedQuoteById(passengerId: string, quoteId: string): Promise<BookingQuoteDocument | null>;
}

const defaultStore: BookingQuoteStore = {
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

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

/**
 * Pure wallet precondition check (F05) reused by both quote display and authoritative booking
 * creation (F06). Rejects bookings when available funds are below the estimated fare or when the
 * wallet is frozen/closed.
 */
export function evaluateWalletPrecondition(input: {
  estimatedFarePaise: number;
  walletStatus: WalletStatus | 'missing';
  availableBalancePaise: number;
}): WalletPrecondition {
  const available =
    input.walletStatus === 'missing' ? 0 : Math.max(0, Math.trunc(input.availableBalancePaise));
  const estimated = Math.max(0, Math.trunc(input.estimatedFarePaise));
  const shortfall = Math.max(0, estimated - available);

  if (input.walletStatus === 'frozen') {
    return {
      walletStatus: 'frozen',
      availableBalancePaise: available,
      estimatedFarePaise: estimated,
      shortfallPaise: shortfall,
      canBook: false,
      reason: 'wallet_frozen',
    };
  }
  if (input.walletStatus === 'closed') {
    return {
      walletStatus: 'closed',
      availableBalancePaise: available,
      estimatedFarePaise: estimated,
      shortfallPaise: shortfall,
      canBook: false,
      reason: 'wallet_closed',
    };
  }
  if (available < estimated) {
    return {
      walletStatus: input.walletStatus,
      availableBalancePaise: available,
      estimatedFarePaise: estimated,
      shortfallPaise: shortfall,
      canBook: false,
      reason: 'insufficient_balance',
    };
  }
  return {
    walletStatus: input.walletStatus,
    availableBalancePaise: available,
    estimatedFarePaise: estimated,
    shortfallPaise: 0,
    canBook: true,
    reason: 'ok',
  };
}

/** Throws `INSUFFICIENT_WALLET_BALANCE` (409) or `FORBIDDEN` (403) when booking cannot proceed. */
export function assertWalletPrecondition(precondition: WalletPrecondition): void {
  if (precondition.canBook) return;
  if (precondition.reason === 'wallet_frozen') {
    throw new AppError('FORBIDDEN', 'Wallet is frozen and cannot be used for bookings');
  }
  if (precondition.reason === 'wallet_closed') {
    throw new AppError('FORBIDDEN', 'Wallet is closed and cannot be used for bookings');
  }
  throw new AppError(
    'INSUFFICIENT_WALLET_BALANCE',
    'Insufficient available wallet balance for the estimated fare',
    {
      errors: [
        {
          estimatedFarePaise: precondition.estimatedFarePaise,
          availableBalancePaise: precondition.availableBalancePaise,
          shortfallPaise: precondition.shortfallPaise,
        },
      ],
    },
  );
}

function toView(
  doc: BookingQuoteDocument,
  availableSeatsOnSegment: number,
  walletRequirement: WalletPrecondition,
): BookingQuoteView {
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

export interface BookingQuoteServiceDependencies {
  capacity: Pick<CapacityService, 'getSegments'>;
  wallet: Pick<WalletService, 'getWallet'>;
  canIncludeWomenOnly?: (passengerId: string) => Promise<boolean>;
  store?: BookingQuoteStore;
  clock?: Clock;
}

export interface BookingQuoteService {
  createQuote(input: CreateBookingQuoteInput): Promise<BookingQuoteView>;
  getOwnedQuote(passengerId: string, quoteId: string): Promise<BookingQuoteDocument>;
}

/**
 * Generates an immutable booking fare quote (E02 matching + E03 paise math + E04/E05 segment
 * capacity check + F01 wallet precondition). Does NOT reserve seats or hold wallet funds;
 * authoritative reservations happen transactionally in F06.
 */
export function createBookingQuoteService(
  deps: BookingQuoteServiceDependencies,
): BookingQuoteService {
  const { capacity, wallet, canIncludeWomenOnly } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async createQuote(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.rideId, 'rideId');
      if (!Number.isSafeInteger(input.seats) || input.seats < 1 || input.seats > 8) {
        throw new AppError('VALIDATION_ERROR', 'seats must be an integer between 1 and 8');
      }

      const now = clock.now();
      const ride = await store.findRideById(input.rideId);
      if (!ride) {
        throw new AppError('RIDE_NOT_FOUND', 'Ride not found');
      }
      if (ride.status !== 'scheduled' || ride.departureAt.getTime() <= now.getTime()) {
        throw new AppError('RIDE_NOT_BOOKABLE', 'This ride is no longer open for booking');
      }
      if (ride.driverId.toHexString() === input.passengerId) {
        throw new AppError('RIDE_NOT_BOOKABLE', 'Drivers cannot book their own ride');
      }
      if (ride.womenOnly) {
        const allowed = canIncludeWomenOnly ? await canIncludeWomenOnly(input.passengerId) : false;
        if (!allowed) {
          throw new AppError('FORBIDDEN', 'This ride is reserved for women passengers');
        }
      }

      const match = matchPickupDropToRoute({
        pickup: input.pickup.location,
        drop: input.drop.location,
        route: ride.route.geometry.coordinates,
        canonicalDistanceMeters: ride.route.distanceMeters,
        driverDetourLimitMeters: ride.driverDetourLimitMeters,
      });
      if (!match.matched) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Pickup/drop does not match this ride route (${match.reason})`,
          { errors: [{ reason: match.reason }] },
        );
      }

      const bins = await capacity.getSegments(input.rideId);
      const availability = projectSegmentAvailability(
        bins,
        match.pickup.routeFraction,
        match.drop.routeFraction,
        input.seats,
      );
      if (!availability) {
        throw new AppError(
          'SEGMENT_CAPACITY_UNAVAILABLE',
          'Not enough seats available on the requested route segment',
        );
      }

      const quote = calculateSegmentFareQuote({
        fullRoutePricePerSeatPaise: ride.pricePerSeatFullRoutePaise,
        canonicalDistanceMeters: ride.route.distanceMeters,
        segmentDistanceMeters: match.segmentDistanceMeters,
        seats: input.seats,
        minimumFarePerSeatPaise: ride.pricingSnapshot.minFarePaise,
        commissionBasisPoints: ride.pricingSnapshot.commissionBasisPoints,
        currency: ride.pricingSnapshot.currency,
        cityConfigVersion: ride.pricingSnapshot.cityConfigVersion,
        clock,
      });

      const passengerWallet = await wallet.getWallet(input.passengerId, undefined, 'passenger');
      const walletRequirement = evaluateWalletPrecondition({
        estimatedFarePaise: quote.totalPassengerPayablePaise,
        walletStatus: passengerWallet ? passengerWallet.status : 'missing',
        availableBalancePaise: passengerWallet ? passengerWallet.availableBalancePaise : 0,
      });

      const expiresAt = new Date(now.getTime() + QUOTE_TTL_SECONDS * 1_000);
      const created = await store.createQuote({
        passengerId: new Types.ObjectId(input.passengerId),
        rideId: ride._id,
        driverId: ride.driverId,
        routeVersion: ride.route.routeVersion,
        seats: input.seats,
        pickup: {
          address: input.pickup.address,
          location: {
            type: 'Point',
            coordinates: [input.pickup.location[0], input.pickup.location[1]],
          },
          snappedLocation: { type: 'Point', coordinates: [...match.pickup.snappedPoint] },
          routeFraction: match.pickup.routeFraction,
          offsetMeters: match.pickup.offsetMeters,
        },
        drop: {
          address: input.drop.address,
          location: {
            type: 'Point',
            coordinates: [input.drop.location[0], input.drop.location[1]],
          },
          snappedLocation: { type: 'Point', coordinates: [...match.drop.snappedPoint] },
          routeFraction: match.drop.routeFraction,
          offsetMeters: match.drop.offsetMeters,
        },
        segmentDistanceMeters: match.segmentDistanceMeters,
        segmentIndexes: availability.segmentIndexes,
        fareSnapshot: {
          fullRoutePricePerSeatPaise: quote.fullRoutePricePerSeatPaise,
          segmentFraction: quote.segmentFraction,
          segmentDistanceMeters: quote.segmentDistanceMeters,
          canonicalDistanceMeters: quote.canonicalDistanceMeters,
          seats: quote.seats,
          rawFarePaise: quote.rawFarePaise,
          minimumFarePaise: quote.minimumFareTotalPaise,
          minimumFareApplied: quote.minimumFareApplied,
          farePaise: quote.farePaise,
          commissionBasisPoints: quote.commissionBasisPoints,
          commissionPercent: quote.commissionPercent,
          commissionPaise: quote.commissionPaise,
          taxPaise: quote.taxPaise,
          driverEarningPaise: quote.driverEarningPaise,
          totalPassengerPayablePaise: quote.totalPassengerPayablePaise,
          currency: quote.currency,
          cityConfigVersion: quote.cityConfigVersion,
          pricingVersion: quote.pricingVersion,
          calculatedAt: quote.calculatedAt,
        },
        estimatedFarePaise: quote.totalPassengerPayablePaise,
        availableWalletBalancePaise: walletRequirement.availableBalancePaise,
        walletShortfallPaise: walletRequirement.shortfallPaise,
        sufficientWalletFunds: walletRequirement.canBook,
        expiresAt,
      });

      return toView(created, availability.availableSeats, walletRequirement);
    },

    async getOwnedQuote(passengerId, quoteId) {
      assertObjectId(passengerId, 'passengerId');
      assertObjectId(quoteId, 'quoteId');
      const quote = await store.findOwnedQuoteById(passengerId, quoteId);
      if (!quote) {
        throw new AppError('NOT_FOUND', 'Booking quote not found');
      }
      if (quote.expiresAt.getTime() <= clock.now().getTime()) {
        throw new AppError('CONFLICT', 'Booking quote has expired; request a fresh quote');
      }
      return quote;
    },
  };
}
