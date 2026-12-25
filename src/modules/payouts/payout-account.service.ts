import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { encryptField } from '../../utils/field-encryption.js';
import { runWithActor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';
import {
  DriverPayoutAccountModel,
  type DriverPayoutAccountDocument,
  type PayoutAccountMethod,
  type PayoutAccountVerificationStatus,
} from './payout-account.model.js';

const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_NUMBER_PATTERN = /^\d{9,18}$/;
const UPI_PATTERN = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z]{2,32}$/;

export const upsertPayoutAccountSchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('bank'),
      account_holder_name: z.string().trim().min(2).max(100),
      account_number: z
        .string()
        .trim()
        .regex(ACCOUNT_NUMBER_PATTERN, 'Enter a valid 9 to 18 digit bank account number'),
      ifsc_code: z
        .string()
        .trim()
        .transform((v) => v.toUpperCase())
        .pipe(z.string().regex(IFSC_PATTERN, 'Enter a valid 11-character IFSC code')),
    })
    .strict(),
  z
    .object({
      method: z.literal('upi'),
      upi_id: z
        .string()
        .trim()
        .transform((v) => v.toLowerCase())
        .pipe(z.string().regex(UPI_PATTERN, 'Enter a valid UPI ID, for example name@upi')),
    })
    .strict(),
]);

export type UpsertPayoutAccountInput = z.output<typeof upsertPayoutAccountSchema>;

export interface DriverPayoutAccountView {
  id: string;
  method: PayoutAccountMethod;
  accountHolderName: string | null;
  accountNumberMasked: string | null;
  ifscCode: string | null;
  upiId: string | null;
  verificationStatus: PayoutAccountVerificationStatus;
  rejectionReason: string | null;
  updatedAt: string;
}

export interface PayoutAccountService {
  get(driverId: string): Promise<DriverPayoutAccountView | null>;
  upsert(driverId: string, input: UpsertPayoutAccountInput): Promise<DriverPayoutAccountView>;
}

function toView(doc: DriverPayoutAccountDocument): DriverPayoutAccountView {
  return {
    id: doc._id.toHexString(),
    method: doc.method,
    accountHolderName: doc.accountHolderName ?? null,
    accountNumberMasked: doc.accountNumberLast4 ? `****${doc.accountNumberLast4}` : null,
    ifscCode: doc.ifscCode ?? null,
    upiId: doc.upiId ?? null,
    verificationStatus: doc.verificationStatus,
    rejectionReason: doc.rejectionReason ?? null,
    updatedAt: doc.updatedAt.toISOString(),
  };
}

export function createPayoutAccountService(deps: { encryptionKey: Buffer }): PayoutAccountService {
  const { encryptionKey } = deps;

  return {
    async get(driverId) {
      const doc = (await DriverPayoutAccountModel.findOne({
        driverId: new Types.ObjectId(driverId),
      }).lean()) as unknown as DriverPayoutAccountDocument | null;
      return doc ? toView(doc) : null;
    },

    async upsert(driverId, input) {
      const ownerId = new Types.ObjectId(driverId);
      const set: Record<string, unknown> = {
        method: input.method,
        verificationStatus: 'pending',
      };
      const unset: Record<string, 1> = {
        rejectionReason: 1,
      };

      if (input.method === 'bank') {
        set['accountHolderName'] = input.account_holder_name;
        set['accountNumberEncrypted'] = encryptField(
          encryptionKey,
          input.account_number,
          `driverPayoutAccounts.accountNumber:${driverId}`,
        );
        set['accountNumberLast4'] = input.account_number.slice(-4);
        set['ifscCode'] = input.ifsc_code;
        unset['upiId'] = 1;
      } else {
        set['upiId'] = input.upi_id;
        unset['accountHolderName'] = 1;
        unset['accountNumberEncrypted'] = 1;
        unset['accountNumberLast4'] = 1;
        unset['ifscCode'] = 1;
      }

      const updated = (await DriverPayoutAccountModel.findOneAndUpdate(
        { driverId: ownerId },
        { $set: set, $unset: unset },
        { upsert: true, returnDocument: 'after' },
      ).lean()) as unknown as DriverPayoutAccountDocument | null;
      if (!updated) throw new AppError('INTERNAL_ERROR', 'Could not save payout account');

      const view = toView(updated);
      await runWithActor({ type: 'user', id: driverId }, () =>
        recordAudit({
          action: 'payout_account.updated',
          entity: 'driver_payout_account',
          entityId: view.id,
          newValue: {
            method: view.method,
            ifscCode: view.ifscCode,
            accountNumberLast4: updated.accountNumberLast4 ?? null,
            hasUpi: Boolean(view.upiId),
            verificationStatus: view.verificationStatus,
          },
        }),
      );
      return view;
    },
  };
}
