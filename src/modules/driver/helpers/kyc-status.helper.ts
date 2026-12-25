import type { KycStatus } from '@/types/enums.js';

/**
 * Permitted review states for a driver profile (`driverProfiles.kycStatus`).
 *
 *   incomplete -> pending
 *   pending    -> approved | rejected
 *   rejected   -> pending
 *   approved   -> suspended
 *   suspended  -> approved | pending
 */
export const KYC_TRANSITIONS: Readonly<Record<KycStatus, readonly KycStatus[]>> = {
  incomplete: ['pending'],
  pending: ['approved', 'rejected'],
  rejected: ['pending'],
  approved: ['suspended'],
  suspended: ['approved', 'pending'],
};

/** Statuses requiring an explicit written reason displayed to the driver and logged in audits. */
export const REASON_REQUIRED: readonly KycStatus[] = ['rejected', 'suspended'];

/** Maximum review/suspension reason length persisted on driver profiles and documents. */
export const MAX_REASON_LENGTH = 500;

/** Returns true when transitioning a driver KYC status from `from` to `to` is valid. */
export function canTransition(from: KycStatus, to: KycStatus): boolean {
  return KYC_TRANSITIONS[from].includes(to);
}

/** Returns every KYC status from which `to` may transition directly. */
export function allowedPredecessors(to: KycStatus): KycStatus[] {
  return (Object.keys(KYC_TRANSITIONS) as KycStatus[]).filter((from) => canTransition(from, to));
}
