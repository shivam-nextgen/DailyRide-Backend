import type { Env } from '../../config/env.js';
import {
  FakeRazorpayProvider,
  HttpRazorpayProvider,
  type PaymentGateway,
} from './razorpay-provider.js';

export function createPaymentGateway(env: Env): PaymentGateway {
  if (env.PAYMENTS_PROVIDER === 'razorpay') {
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required');
    }
    return new HttpRazorpayProvider({
      keyId: env.RAZORPAY_KEY_ID,
      keySecret: env.RAZORPAY_KEY_SECRET,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
    });
  }
  return new FakeRazorpayProvider({
    ...(env.RAZORPAY_WEBHOOK_SECRET ? { webhookSecret: env.RAZORPAY_WEBHOOK_SECRET } : {}),
  });
}

export * from './razorpay-provider.js';
