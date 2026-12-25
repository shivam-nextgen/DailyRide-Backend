import { Types } from 'mongoose';
import { assertObjectId } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import {
  calculateSegmentFareQuote,
  matchPickupDropToRoute,
  projectSegmentAvailability,
} from '@/modules/rides/index.js';
import { systemClock } from '@/utils/date.js';
import { toBookingQuoteDto } from '../helpers/booking-mapper.helper.js';
import { evaluateWalletPrecondition } from '../helpers/wallet-precondition.helper.js';
import type {
  BookingQuoteService,
  BookingQuoteServiceDependencies,
} from '../interfaces/bookings.interface.js';
import { createBookingQuoteRepository } from '../repositories/booking.repository.js';

/** Ephemeral validity window of a booking quote (5 minutes). */
export const QUOTE_TTL_SECONDS = 300;

/**
 * Generates an immutable booking fare quote (route matching + exact paise math + segment capacity
 * check + wallet precondition). Does NOT reserve seats or hold wallet funds; authoritative
 * reservations happen transactionally in `createBookingService`.
 */
export function createBookingQuoteService(
  deps: BookingQuoteServiceDependencies,
): BookingQuoteService {
  const { capacity, wallet, canIncludeWomenOnly } = deps;
  const repository = deps.repository ?? deps.store ?? createBookingQuoteRepository();
  const clock = deps.clock ?? systemClock;

  return {
    async createQuote(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.rideId, 'rideId');
      if (!Number.isSafeInteger(input.seats) || input.seats < 1 || input.seats > 8) {
        throw new AppError('VALIDATION_ERROR', 'seats must be an integer between 1 and 8');
      }

      const now = clock.now();
      const ride = await repository.findRideById(input.rideId);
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
      const created = await repository.createQuote({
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

      return toBookingQuoteDto(created, availability.availableSeats, walletRequirement);
    },

    async getOwnedQuote(passengerId, quoteId) {
      assertObjectId(passengerId, 'passengerId');
      assertObjectId(quoteId, 'quoteId');
      const quote = await repository.findOwnedQuoteById(passengerId, quoteId);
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
