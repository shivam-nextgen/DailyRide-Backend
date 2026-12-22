import type { Types } from 'mongoose';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { WalletHoldStatus } from '../../types/enums.js';

/**
 * Per-booking reservation against a passenger's wallet available balance.
 * Unique index `bookingId_unique` enforces at most one hold per booking.
 * Invariant: `releasedPaise + (settledFarePaise ?? 0) <= estimatedFarePaise`.
 */
export interface WalletHold {
  walletId: Types.ObjectId;
  passengerId: Types.ObjectId;
  bookingId: Types.ObjectId;
  estimatedFarePaise: number;
  releasedPaise: number;
  settledFarePaise?: number | undefined;
  status: WalletHoldStatus;
  expiresAt?: Date | undefined;
  settledAt?: Date | undefined;
  releasedAt?: Date | undefined;
}

export type WalletHoldDocument = WalletHold & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const walletHoldSchema = createSchema(
  {
    walletId: { ...refField('wallets'), immutable: true },
    passengerId: { ...refField('users'), immutable: true },
    bookingId: { ...refField('bookings'), immutable: true },
    estimatedFarePaise: { ...paiseField(), min: 1, immutable: true },
    releasedPaise: paiseField({ default: 0 }),
    settledFarePaise: paiseField({ required: false }),
    status: enumField(WalletHoldStatus, { default: 'active' }),
    expiresAt: { type: Date },
    settledAt: { type: Date },
    releasedAt: { type: Date },
  },
  { collection: 'walletHolds' },
);

walletHoldSchema.pre('validate', function () {
  const estimated = BigInt((this.get('estimatedFarePaise') as number | undefined) ?? 0);
  const released = BigInt((this.get('releasedPaise') as number | undefined) ?? 0);
  const settled = BigInt((this.get('settledFarePaise') as number | undefined) ?? 0);
  if (released + settled > estimated) {
    this.invalidate(
      'releasedPaise',
      'releasedPaise + settledFarePaise cannot exceed estimatedFarePaise',
    );
  }
});

lockFields(walletHoldSchema, ['walletId', 'passengerId', 'bookingId', 'estimatedFarePaise']);

export const WalletHoldModel = defineModel<WalletHold>('WalletHold', walletHoldSchema);
