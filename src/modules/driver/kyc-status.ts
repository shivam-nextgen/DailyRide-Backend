import type { KycStatus } from '../../types/enums.js';

/**
 * The review state of a driver (`driverProfiles.kycStatus`). It is a small state machine and nothing may move
 * between states except along these arrows:
 *
 *   incomplete -> pending            documents submitted for review (C07)
 *   pending    -> approved           an admin approved the driver (C08)
 *   pending    -> rejected           an admin rejected the driver, with a reason (C08)
 *   rejected   -> pending            the driver fixed the problem and submitted again
 *   approved   -> suspended          an admin or an automatic rule (expired document, strikes) stopped the driver
 *   suspended  -> approved           an admin reactivated the driver
 *   suspended  -> pending            the driver renewed documents and asked for a new review
 *
 * Everything else is refused, for example incomplete -> approved (no review happened) and rejected -> approved
 * (a rejection is answered by a new review, not overturned silently).
 */
export const KYC_TRANSITIONS: Readonly<Record<KycStatus, readonly KycStatus[]>> = {
  incomplete: ['pending'],
  pending: ['approved', 'rejected'],
  rejected: ['pending'],
  approved: ['suspended'],
  suspended: ['approved', 'pending'],
};

/** States that need a written reason, which the driver sees and the audit trail keeps. */
export const REASON_REQUIRED: readonly KycStatus[] = ['rejected', 'suspended'];

export const MAX_REASON_LENGTH = 500;

export function canTransition(from: KycStatus, to: KycStatus): boolean {
  return KYC_TRANSITIONS[from].includes(to);
}

/** Every state from which `to` can be reached. Used as a database filter, so the check and the write are one step. */
export function allowedPredecessors(to: KycStatus): KycStatus[] {
  return (Object.keys(KYC_TRANSITIONS) as KycStatus[]).filter((from) => canTransition(from, to));
}
