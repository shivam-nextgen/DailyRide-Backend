import type { VehicleStatus, VehicleTypeCode } from '../../types/enums.js';

/**
 * Rules about vehicles that hold whatever the database says.
 *
 * A bike carries the driver and exactly one passenger. This is a confirmed business rule, so it is a constant in
 * code: even if the bike's vehicle type in the database were changed to allow more seats, a bike would still be
 * limited to one.
 */
export const BIKE_PASSENGER_SEATS = 1;

/** Upper bound for any vehicle type, as a guard against typos in master data (e.g. up to 10 passenger seats). */
export const MAX_PASSENGER_SEATS_ANY_TYPE = 10;

/** A driver may register at most one vehicle of each type (one Bike + one Car). */
export const MAX_VEHICLES_PER_TYPE = 1;

/** A driver may register at most one Bike and one Car. Each takes a unique slot as an extra guard. */
export const MAX_VEHICLES_PER_DRIVER = 2;

/** The most passenger seats a vehicle of this type can have. The driver is never counted. */
export function maxPassengerSeats(code: VehicleTypeCode, typeMaximum: number): number {
  if (code === 'BIKE') return BIKE_PASSENGER_SEATS;
  return Math.min(typeMaximum, MAX_PASSENGER_SEATS_ANY_TYPE);
}

/**
 * Indian registration numbers as people write them (`GJ 05 AB 1234`, `gj-05-ab-1234`) become one form: upper case,
 * no spaces or punctuation (`GJ05AB1234`). Two shapes are accepted:
 * - the state series: 2 letters, 1 or 2 digits, up to 3 letters, 1 to 4 digits (GJ05AB1234, DL3CAB1234, MH12A1);
 * - the Bharat series: 2 digits (year), BH, 4 digits, 1 or 2 letters (22BH1234AA).
 * Returns null for anything else.
 */
const STATE_SERIES = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{1,4}$/;
const BHARAT_SERIES = /^\d{2}BH\d{4}[A-Z]{1,2}$/;

export function normalizePlateNumber(input: string): string | null {
  if (typeof input !== 'string' || input.length > 20) return null;
  if (!/^[A-Za-z0-9\s\-.]+$/.test(input)) return null;
  const plate = input.replace(/[\s\-.]/g, '').toUpperCase();
  return STATE_SERIES.test(plate) || BHARAT_SERIES.test(plate) ? plate : null;
}

/**
 * The review state of a vehicle. Nothing may move between states except along these arrows:
 *
 *   incomplete -> pending            every required vehicle document was uploaded
 *   pending    -> approved           an admin approved the vehicle and set its verified seats
 *   pending    -> rejected           an admin rejected the vehicle, with a reason
 *   rejected   -> pending            the driver uploaded a replacement document
 *   approved   -> suspended          an admin or an automatic rule (expired document) stopped the vehicle
 *   suspended  -> approved | pending reactivated by an admin, or sent back to review
 */
export const VEHICLE_TRANSITIONS: Readonly<Record<VehicleStatus, readonly VehicleStatus[]>> = {
  incomplete: ['pending'],
  pending: ['approved', 'rejected'],
  rejected: ['pending'],
  approved: ['suspended'],
  suspended: ['approved', 'pending'],
};

export function canTransitionVehicle(from: VehicleStatus, to: VehicleStatus): boolean {
  return VEHICLE_TRANSITIONS[from].includes(to);
}

export function vehiclePredecessors(to: VehicleStatus): VehicleStatus[] {
  return (Object.keys(VEHICLE_TRANSITIONS) as VehicleStatus[]).filter((from) =>
    canTransitionVehicle(from, to),
  );
}

/** Fields that describe what the vehicle is. They can only change before the vehicle is in review or approved. */
export const KEY_VEHICLE_FIELDS = [
  'make',
  'model',
  'year',
  'plateNumber',
  'declaredPassengerSeats',
] as const;

/** States in which the key fields may still be edited by the driver. */
export const EDITABLE_STATES: readonly VehicleStatus[] = ['incomplete', 'rejected'];
