import type { WalletStatus, Currency } from '@/types/enums.js';
import type { CapacityService } from '@/modules/capacity/index.js';
import type { RideDocument } from '@/modules/rides/index.js';
import type { WalletService } from '@/modules/wallet/index.js';
import type { Clock } from '@/utils/date.js';
import type { LngLat } from '@/utils/route-geometry.js';
import type { BookingQuote, BookingQuoteDocument } from '../models/booking-quote.model.js';

/** Wallet precondition reason code returned during quote evaluation. */
export type WalletPreconditionReason =
  'ok' | 'insufficient_balance' | 'wallet_frozen' | 'wallet_closed';

/** Precondition check result pairing passenger wallet status and estimated booking fare. */
export interface WalletPrecondition {
  walletStatus: WalletStatus | 'missing';
  availableBalancePaise: number;
  estimatedFarePaise: number;
  shortfallPaise: number;
  canBook: boolean;
  reason: WalletPreconditionReason;
}

/** Public booking quote DTO returned before booking creation. */
export interface BookingQuoteDto {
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

/** Backwards-compatible alias for `BookingQuoteDto`. */
export type BookingQuoteView = BookingQuoteDto;

/** Input payload for creating a passenger booking quote. */
export interface CreateBookingQuoteInput {
  passengerId: string;
  rideId: string;
  pickup: { address: string; location: LngLat };
  drop: { address: string; location: LngLat };
  seats: number;
}

/** Persistence contract for booking fare quotes and ride lookups. */
export interface BookingQuoteRepository {
  findRideById(rideId: string): Promise<RideDocument | null>;
  createQuote(doc: BookingQuote): Promise<BookingQuoteDocument>;
  findOwnedQuoteById(passengerId: string, quoteId: string): Promise<BookingQuoteDocument | null>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type BookingQuoteStore = BookingQuoteRepository;

/** Dependencies accepted by `createBookingQuoteService`. */
export interface BookingQuoteServiceDependencies {
  capacity: Pick<CapacityService, 'getSegments'>;
  wallet: Pick<WalletService, 'getWallet'>;
  canIncludeWomenOnly?: (passengerId: string) => Promise<boolean>;
  repository?: BookingQuoteRepository;
  store?: BookingQuoteRepository;
  clock?: Clock;
}

/** Ephemeral booking quote generation and retrieval service. */
export interface BookingQuoteService {
  createQuote(input: CreateBookingQuoteInput): Promise<BookingQuoteDto>;
  getOwnedQuote(passengerId: string, quoteId: string): Promise<BookingQuoteDocument>;
}
