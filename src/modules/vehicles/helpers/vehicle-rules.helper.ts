import type { VehicleStatus, VehicleTypeCode } from '@/types/enums.js';
import { normalizePlateNumber } from '@/utils/vehicle-plate.js';

export { normalizePlateNumber };

/** A bike carries the driver and exactly one passenger regardless of DB config. */
export const BIKE_PASSENGER_SEATS = 1;

/** Upper bound for any vehicle type, as a guard against typos in master data. */
export const MAX_PASSENGER_SEATS_ANY_TYPE = 10;

/** A driver may register at most one vehicle of each type (e.g. one Bike + one Car). */
export const MAX_VEHICLES_PER_TYPE = 1;

/** A driver may register at most one Bike and one Car. */
export const MAX_VEHICLES_PER_DRIVER = 2;

/** Maximum passenger seats permitted for a vehicle type (driver excluded). */
export function maxPassengerSeats(code: VehicleTypeCode, typeMaximum: number): number {
  if (code === 'BIKE') return BIKE_PASSENGER_SEATS;
  return Math.min(typeMaximum, MAX_PASSENGER_SEATS_ANY_TYPE);
}

/**
 * Permitted review state transitions for a driver vehicle.
 *
 *   incomplete -> pending
 *   pending    -> approved | rejected
 *   rejected   -> pending
 *   approved   -> suspended
 *   suspended  -> approved | pending
 */
export const VEHICLE_TRANSITIONS: Readonly<Record<VehicleStatus, readonly VehicleStatus[]>> = {
  incomplete: ['pending'],
  pending: ['approved', 'rejected'],
  rejected: ['pending'],
  approved: ['suspended'],
  suspended: ['approved', 'pending'],
};

/** Returns true when transitioning a vehicle from `from` to `to` is valid. */
export function canTransitionVehicle(from: VehicleStatus, to: VehicleStatus): boolean {
  return VEHICLE_TRANSITIONS[from].includes(to);
}

/** Returns all vehicle statuses that may transition directly into `to`. */
export function vehiclePredecessors(to: VehicleStatus): VehicleStatus[] {
  return (Object.keys(VEHICLE_TRANSITIONS) as VehicleStatus[]).filter((from) =>
    canTransitionVehicle(from, to),
  );
}

/** Fields describing vehicle identity that lock once the vehicle enters review or approval. */
export const KEY_VEHICLE_FIELDS = [
  'make',
  'model',
  'year',
  'plateNumber',
  'declaredPassengerSeats',
] as const;

/** Statuses in which key identity fields may still be edited by the driver. */
export const EDITABLE_STATES: readonly VehicleStatus[] = ['incomplete', 'rejected'];
