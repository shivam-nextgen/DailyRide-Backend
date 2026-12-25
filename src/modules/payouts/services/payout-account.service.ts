import { AppError } from '@/errors/app-error.js';
import { runWithActor } from '@/modules/audit/actor.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import { encryptField } from '@/utils/field-encryption.js';
import type {
  DriverPayoutAccountDto,
  PayoutAccountRepository,
  PayoutAccountService,
} from '../interfaces/payouts.interface.js';
import type { DriverPayoutAccountDocument } from '../models/payout-account.model.js';
import { defaultPayoutAccountRepository } from '../repositories/payout-account.repository.js';

function toDto(doc: DriverPayoutAccountDocument): DriverPayoutAccountDto {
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

/** Creates the service managing masked driver bank/UPI payout destinations with audit logs. */
export function createPayoutAccountService(deps: {
  encryptionKey: Buffer;
  repository?: PayoutAccountRepository;
}): PayoutAccountService {
  const { encryptionKey } = deps;
  const repository = deps.repository ?? defaultPayoutAccountRepository;

  return {
    async get(driverId) {
      const doc = await repository.findByDriverId(driverId);
      return doc ? toDto(doc) : null;
    },

    async upsert(driverId, input) {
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

      const updated = await repository.upsertByDriverId(driverId, set, unset);
      if (!updated) throw new AppError('INTERNAL_ERROR', 'Could not save payout account');

      const dto = toDto(updated);
      await runWithActor({ type: 'user', id: driverId }, () =>
        recordAudit({
          action: 'payout_account.updated',
          entity: 'driver_payout_account',
          entityId: dto.id,
          newValue: {
            method: dto.method,
            ifscCode: dto.ifscCode,
            accountNumberLast4: updated.accountNumberLast4 ?? null,
            hasUpi: Boolean(dto.upiId),
            verificationStatus: dto.verificationStatus,
          },
        }),
      );
      return dto;
    },
  };
}
