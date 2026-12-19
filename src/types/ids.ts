import { z } from 'zod';

declare const brand: unique symbol;

/** Adds a compile-time-only tag so that, for example, a UserId cannot be passed as a RideId. */
export type Brand<T, Name extends string> = T & { readonly [brand]: Name };

/** A MongoDB ObjectId as a lowercase 24-character hex string, tagged with the entity it identifies. */
export type Id<Entity extends string> = Brand<string, `Id:${Entity}`>;

export type UserId = Id<'User'>;
export type AdminId = Id<'Admin'>;
export type VehicleId = Id<'Vehicle'>;
export type RideId = Id<'Ride'>;
export type BookingId = Id<'Booking'>;
export type WalletId = Id<'Wallet'>;
export type WalletHoldId = Id<'WalletHold'>;
export type PaymentId = Id<'Payment'>;
export type CityId = Id<'City'>;
export type ServiceAreaId = Id<'ServiceArea'>;

/** Source of truth for what an ID looks like. Also published in the OpenAPI `ObjectId` schema. */
export const OBJECT_ID_PATTERN = '^[0-9a-fA-F]{24}$';
const OBJECT_ID_REGEX = new RegExp(OBJECT_ID_PATTERN);

export function isObjectIdString(value: unknown): value is string {
  return typeof value === 'string' && OBJECT_ID_REGEX.test(value);
}

/**
 * Converts a trusted value (for example `doc._id.toString()`) into a typed ID.
 * Throws for anything that is not a 24-character hex string.
 * For untrusted input use `idSchema()` so the caller gets a 422 response instead.
 */
export function asId<Entity extends string>(value: unknown): Id<Entity> {
  if (!isObjectIdString(value)) {
    throw new TypeError('Invalid id: expected a 24-character hex string');
  }
  return value.toLowerCase() as Id<Entity>;
}

/** Zod schema for IDs in params, query strings and bodies. Normalises to lowercase. */
export function idSchema<Entity extends string>() {
  return z
    .string()
    .regex(OBJECT_ID_REGEX, 'Must be a 24-character hex id')
    .transform((value) => value.toLowerCase() as Id<Entity>);
}

/** Case-insensitive ID comparison. IDs are normalised to lowercase, but callers may hold raw strings. */
export function sameId(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
