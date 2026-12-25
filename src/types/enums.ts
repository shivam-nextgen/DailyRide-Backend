import { z } from 'zod';

/**
 * Builds a string enum with a runtime list, a Zod schema and a type guard.
 * Values mirror the architecture document (section 5). Changing one is a contract change:
 * update openapi.yaml too (a test compares them).
 */
function defineEnum<const Values extends readonly [string, ...string[]]>(values: Values) {
  const set: ReadonlySet<string> = new Set(values);
  return {
    values,
    schema: z.enum(values),
    is: (value: unknown): value is Values[number] => typeof value === 'string' && set.has(value),
  };
}

export const UserRole = defineEnum(['passenger', 'driver'] as const);
export type UserRole = (typeof UserRole.values)[number];

export const UserStatus = defineEnum(['active', 'blocked', 'deleted'] as const);
export type UserStatus = (typeof UserStatus.values)[number];

export const Language = defineEnum(['en', 'hi', 'gu'] as const);
export type Language = (typeof Language.values)[number];
/** Optional profile field. Women-only rides (later task) depend on it, so it is a fixed list, not free text. */
export const Gender = defineEnum(['male', 'female', 'other'] as const);
export type Gender = (typeof Gender.values)[number];
/**
 * Why a reviewer rejected a document or a driver. The code is stable (apps show a message in the driver's language)
 * and a written note can add detail. `OTHER` always needs a note.
 */
export const ReviewReasonCode = defineEnum([
  'DOCUMENT_UNREADABLE',
  'DOCUMENT_EXPIRED',
  'DOCUMENT_MISMATCH',
  'DOCUMENT_INVALID',
  'DOCUMENT_MISSING',
  'OTHER',
] as const);
export type ReviewReasonCode = (typeof ReviewReasonCode.values)[number];

/** Whether a country, state or city can currently be used for rides. Catalog entries are never deleted. */
export const ActivationStatus = defineEnum(['active', 'inactive'] as const);
export type ActivationStatus = (typeof ActivationStatus.values)[number];

/** Lifecycle of one version of a service area: draft (not live), active (live), retired (replaced or withdrawn). */
export const ServiceAreaStatus = defineEnum(['draft', 'active', 'retired'] as const);
export type ServiceAreaStatus = (typeof ServiceAreaStatus.values)[number];

/** One version of a city's configuration: `active` is the live one, `retired` versions are history. */
export const ConfigVersionStatus = defineEnum(['active', 'retired'] as const);
export type ConfigVersionStatus = (typeof ConfigVersionStatus.values)[number];

export const Currency = defineEnum(['INR'] as const);
export type Currency = (typeof Currency.values)[number];

/** Format for dynamic vehicle type codes (for example BIKE, CAR, AUTO, SUV, EV_CAR). */
export const VEHICLE_TYPE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,23}$/;

export const VehicleTypeCode = {
  /** Default seeded vehicle type codes. Admins can create additional uppercase codes dynamically. */
  values: ['BIKE', 'CAR'] as const,
  schema: z
    .string()
    .regex(
      VEHICLE_TYPE_CODE_PATTERN,
      'Use uppercase letters, digits and underscores (2-24 chars), starting with a letter',
    ),
  is: (value: unknown): value is VehicleTypeCode =>
    typeof value === 'string' && VEHICLE_TYPE_CODE_PATTERN.test(value),
};
export type VehicleTypeCode = string;

export const BookingMode = defineEnum(['instant', 'approval'] as const);
export type BookingMode = (typeof BookingMode.values)[number];

export const RideStatus = defineEnum([
  'scheduled',
  'paused',
  'full',
  'started',
  'completed',
  'cancelled',
  'expired',
] as const);
export type RideStatus = (typeof RideStatus.values)[number];

export const BookingStatus = defineEnum([
  'pending',
  'awaiting_driver',
  'confirmed',
  'rejected',
  'expired',
  'picked_up',
  'completed',
  'cancelled_by_passenger',
  'cancelled_by_driver',
  'no_show',
] as const);
export type BookingStatus = (typeof BookingStatus.values)[number];

export const BookingPaymentStatus = defineEnum([
  'not_due',
  'held',
  'paid',
  'failed',
  'refunded',
  'partially_refunded',
  'settlement_exception',
] as const);
export type BookingPaymentStatus = (typeof BookingPaymentStatus.values)[number];

export const CancelledBy = defineEnum(['passenger', 'driver', 'admin'] as const);
export type CancelledBy = (typeof CancelledBy.values)[number];

export const KycStatus = defineEnum([
  'incomplete',
  'pending',
  'approved',
  'rejected',
  'suspended',
] as const);
export type KycStatus = (typeof KycStatus.values)[number];

export const DocumentStatus = defineEnum(['pending', 'approved', 'rejected', 'expired'] as const);
export type DocumentStatus = (typeof DocumentStatus.values)[number];

/** Review state of a vehicle. `incomplete` until every required vehicle document is uploaded. */
export const VehicleStatus = defineEnum([
  'incomplete',
  'pending',
  'approved',
  'rejected',
  'suspended',
] as const);
export type VehicleStatus = (typeof VehicleStatus.values)[number];

export const WalletStatus = defineEnum(['active', 'frozen', 'closed'] as const);
export type WalletStatus = (typeof WalletStatus.values)[number];

export const WalletTransactionType = defineEnum([
  'credit',
  'debit',
  'hold',
  'release',
  'settlement',
] as const);
export type WalletTransactionType = (typeof WalletTransactionType.values)[number];

export const WalletTransactionSource = defineEnum([
  'razorpay_topup',
  'ride_hold',
  'ride_payment',
  'ride_earning',
  'refund',
  'promo_credit',
  'payout',
  'adjustment',
] as const);
export type WalletTransactionSource = (typeof WalletTransactionSource.values)[number];

export const WalletHoldStatus = defineEnum(['active', 'settled', 'released', 'exception'] as const);
export type WalletHoldStatus = (typeof WalletHoldStatus.values)[number];

export const CapacityReservationStatus = defineEnum(['held', 'confirmed', 'released'] as const);
export type CapacityReservationStatus = (typeof CapacityReservationStatus.values)[number];

export const GatewayPaymentStatus = defineEnum([
  'created',
  'authorized',
  'captured',
  'failed',
  'refunded',
] as const);
export type GatewayPaymentStatus = (typeof GatewayPaymentStatus.values)[number];

export const PayoutStatus = defineEnum([
  'requested',
  'approved',
  'processing',
  'paid',
  'rejected',
  'failed',
] as const);
export type PayoutStatus = (typeof PayoutStatus.values)[number];

export const PayoutMethod = defineEnum(['bank_transfer', 'upi'] as const);
export type PayoutMethod = (typeof PayoutMethod.values)[number];

export const PaymentPurpose = defineEnum(['wallet_topup', 'other'] as const);
export type PaymentPurpose = (typeof PaymentPurpose.values)[number];

export const PaymentGatewayName = defineEnum(['razorpay'] as const);
export type PaymentGatewayName = (typeof PaymentGatewayName.values)[number];

export const OutboxEventStatus = defineEnum(['pending', 'published', 'failed'] as const);
export type OutboxEventStatus = (typeof OutboxEventStatus.values)[number];

export const WebhookProcessingStatus = defineEnum([
  'received',
  'processed',
  'ignored',
  'failed',
] as const);
export type WebhookProcessingStatus = (typeof WebhookProcessingStatus.values)[number];

export const ReviewDirection = defineEnum(['passenger_to_driver', 'driver_to_passenger'] as const);
export type ReviewDirection = (typeof ReviewDirection.values)[number];

export const ReviewModerationStatus = defineEnum(['visible', 'flagged', 'hidden'] as const);
export type ReviewModerationStatus = (typeof ReviewModerationStatus.values)[number];

export const SosStatus = defineEnum([
  'triggered',
  'acknowledged',
  'escalated',
  'resolved',
  'false_alarm',
] as const);
export type SosStatus = (typeof SosStatus.values)[number];

export const SosSeverity = defineEnum(['high', 'critical'] as const);
export type SosSeverity = (typeof SosSeverity.values)[number];

export const SupportCategory = defineEnum([
  'booking',
  'payment',
  'wallet',
  'safety',
  'driver_conduct',
  'app_bug',
  'other',
] as const);
export type SupportCategory = (typeof SupportCategory.values)[number];

export const SupportPriority = defineEnum(['low', 'medium', 'high', 'urgent'] as const);
export type SupportPriority = (typeof SupportPriority.values)[number];

export const SupportStatus = defineEnum([
  'open',
  'assigned',
  'in_progress',
  'waiting_user',
  'resolved',
  'closed',
] as const);
export type SupportStatus = (typeof SupportStatus.values)[number];

export const WalletReferenceType = defineEnum([
  'booking',
  'payment',
  'refund',
  'payout',
  'admin_adjustment',
] as const);
export type WalletReferenceType = (typeof WalletReferenceType.values)[number];
