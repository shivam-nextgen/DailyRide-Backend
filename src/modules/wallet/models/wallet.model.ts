import type { Types } from 'mongoose';
import {
  createAppendOnlySchema,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '@/database/schema-conventions.js';
import {
  Currency,
  UserRole,
  WalletStatus,
  WalletTransactionSource,
  WalletTransactionType,
} from '@/types/enums.js';
import { WalletReferenceType } from '../helpers/ledger.helper.js';

/**
 * Authoritative balance snapshot for one user (passenger or driver).
 * Unique index `userId_unique` enforces one wallet per user.
 * Invariant: `availableBalancePaise + heldBalancePaise === lifetimeCreditPaise - lifetimeDebitPaise`.
 */
export interface Wallet {
  userId: Types.ObjectId;
  ownerRole: UserRole;
  currency: Currency;
  availableBalancePaise: number;
  heldBalancePaise: number;
  lifetimeCreditPaise: number;
  lifetimeDebitPaise: number;
  status: WalletStatus;
}

export type WalletDocument = Wallet & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const walletSchema = createSchema(
  {
    userId: { ...refField('users'), immutable: true },
    ownerRole: { ...enumField(UserRole), immutable: true },
    currency: { ...enumField(Currency, { default: 'INR' }), immutable: true },
    availableBalancePaise: paiseField({ default: 0 }),
    heldBalancePaise: paiseField({ default: 0 }),
    lifetimeCreditPaise: paiseField({ default: 0 }),
    lifetimeDebitPaise: paiseField({ default: 0 }),
    status: enumField(WalletStatus, { default: 'active' }),
  },
  { collection: 'wallets' },
);

walletSchema.pre('validate', function () {
  const available = BigInt((this.get('availableBalancePaise') as number | undefined) ?? 0);
  const held = BigInt((this.get('heldBalancePaise') as number | undefined) ?? 0);
  const credit = BigInt((this.get('lifetimeCreditPaise') as number | undefined) ?? 0);
  const debit = BigInt((this.get('lifetimeDebitPaise') as number | undefined) ?? 0);
  if (available + held !== credit - debit) {
    this.invalidate(
      'availableBalancePaise',
      'availableBalancePaise + heldBalancePaise must equal lifetimeCreditPaise - lifetimeDebitPaise',
    );
  }
});

lockFields(walletSchema, ['userId', 'ownerRole', 'currency']);

export const WalletModel = defineModel<Wallet>('Wallet', walletSchema);

/**
 * Append-only immutable wallet ledger entry. Every balance change writes exactly one entry
 * in the same MongoDB transaction. Unique index `idempotencyKey_unique` prevents duplicate writes.
 */
export interface WalletTransaction {
  walletId: Types.ObjectId;
  userId: Types.ObjectId;
  ownerRole: UserRole;
  type: WalletTransactionType;
  source: WalletTransactionSource;
  amountPaise: number;
  availableAfterPaise: number;
  heldAfterPaise: number;
  referenceType: WalletReferenceType;
  referenceId: Types.ObjectId;
  idempotencyKey: string;
  description?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export type WalletTransactionDocument = WalletTransaction & {
  _id: Types.ObjectId;
  createdAt: Date;
};

const walletTransactionSchema = createAppendOnlySchema(
  {
    walletId: { ...refField('wallets'), immutable: true },
    userId: { ...refField('users'), immutable: true },
    ownerRole: { ...enumField(UserRole), immutable: true },
    type: { ...enumField(WalletTransactionType), immutable: true },
    source: { ...enumField(WalletTransactionSource), immutable: true },
    amountPaise: {
      ...paiseField(),
      min: 1,
      immutable: true,
    },
    availableAfterPaise: { ...paiseField(), immutable: true },
    heldAfterPaise: { ...paiseField(), immutable: true },
    referenceType: { ...enumField(WalletReferenceType), immutable: true },
    referenceId: { ...refField('references'), immutable: true },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 128,
      immutable: true,
    },
    description: { type: String, trim: true, maxlength: 500, immutable: true },
    metadata: { type: Object, immutable: true },
  },
  { collection: 'walletTransactions' },
);

export const WalletTransactionModel = defineModel<WalletTransaction>(
  'WalletTransaction',
  walletTransactionSchema,
);
