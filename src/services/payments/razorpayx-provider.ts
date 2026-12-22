import { randomBytes } from 'node:crypto';
import type { Currency } from '../../types/enums.js';

export interface CreatePayoutRequest {
  payoutId: string;
  driverId: string;
  amountPaise: number;
  currency: Currency;
  method: 'bank_transfer' | 'upi';
  fundAccountId?: string | undefined;
  idempotencyKey: string;
}

export interface CreatePayoutResult {
  gatewayPayoutId: string;
  status: 'processing' | 'processed' | 'failed';
  utr?: string | undefined;
}

export interface PayoutGateway {
  createPayout(input: CreatePayoutRequest): Promise<CreatePayoutResult>;
}

/**
 * Development & test RazorpayX payout adapter. Real HTTP integration uses
 * `RAZORPAYX_ACCOUNT_NUMBER` and gateway credentials configured in production.
 */
export class FakeRazorpayXProvider implements PayoutGateway {
  createPayout(input: CreatePayoutRequest): Promise<CreatePayoutResult> {
    const gatewayPayoutId = `pout_fake_${randomBytes(8).toString('hex')}`;
    return Promise.resolve({
      gatewayPayoutId,
      status: input.amountPaise > 0 ? 'processing' : 'failed',
    });
  }
}
