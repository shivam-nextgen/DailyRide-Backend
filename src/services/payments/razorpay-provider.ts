import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import type { Currency } from '../../types/enums.js';

export const RAZORPAY_API_BASE_URL = 'https://api.razorpay.com/v1';
export const DEFAULT_RAZORPAY_TIMEOUT_MS = 10_000;
export const FAKE_RAZORPAY_KEY_ID = 'rzp_test_fake_key_id';
export const FAKE_RAZORPAY_KEY_SECRET = 'fake-razorpay-key-secret-do-not-use-in-production';
export const FAKE_RAZORPAY_WEBHOOK_SECRET = 'fake-razorpay-webhook-secret-do-not-use-in-production';

const HEX_SHA256 = /^[0-9a-f]{64}$/i;

export interface CreateGatewayOrderInput {
  amountPaise: number;
  currency: Currency;
  receipt: string;
  notes?: Readonly<Record<string, string>>;
}

export interface CreateGatewayOrderResult {
  gatewayOrderId: string;
  amountPaise: number;
  currency: Currency;
  status: string;
  rawResponseRedacted: Record<string, unknown>;
}

export interface PaymentGateway {
  readonly keyId: string;
  createOrder(input: CreateGatewayOrderInput): Promise<CreateGatewayOrderResult>;
  verifyCheckoutSignature(input: {
    gatewayOrderId: string;
    gatewayPaymentId: string;
    signature: string;
  }): boolean;
  verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean;
}

/**
 * Constant-time HMAC-SHA256 hex digest check. Rejects malformed/wrong-length signatures before
 * invoking `timingSafeEqual` so it never throws or leaks secret bytes.
 */
export function verifyHmacSha256Hex(
  payload: Buffer | string,
  signature: string,
  secret: string,
): boolean {
  if (!secret || !HEX_SHA256.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(signature, 'hex');
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

/** Helper used by tests and dev tools to compute a valid Razorpay checkout signature. */
export function computeCheckoutSignature(
  gatewayOrderId: string,
  gatewayPaymentId: string,
  keySecret: string,
): string {
  return createHmac('sha256', keySecret)
    .update(`${gatewayOrderId}|${gatewayPaymentId}`)
    .digest('hex');
}

const razorpayOrderResponseSchema = z.object({
  id: z.string().min(1),
  amount: z.number().int().positive(),
  currency: z.enum(['INR']),
  status: z.string().min(1),
  receipt: z.string().optional(),
  created_at: z.number().int().optional(),
});

export interface HttpRazorpayProviderOptions {
  keyId: string;
  keySecret: string;
  webhookSecret?: string | undefined;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export class HttpRazorpayProvider implements PaymentGateway {
  readonly keyId: string;
  private readonly keySecret: string;
  private readonly webhookSecret: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpRazorpayProviderOptions) {
    this.keyId = options.keyId;
    this.keySecret = options.keySecret;
    this.webhookSecret = options.webhookSecret ?? '';
    this.baseUrl = (options.baseUrl ?? RAZORPAY_API_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_RAZORPAY_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async createOrder(input: CreateGatewayOrderInput): Promise<CreateGatewayOrderResult> {
    const auth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64');
    const url = `${this.baseUrl}/orders`;
    const body = {
      amount: input.amountPaise,
      currency: input.currency,
      receipt: input.receipt.slice(0, 40),
      ...(input.notes ? { notes: input.notes } : {}),
    };

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // Never forward raw fetch errors that could carry sensitive request metadata.
      throw new AppError('SERVICE_UNAVAILABLE', 'Payment gateway is temporarily unavailable', {
        cause: error,
      });
    }

    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Payment gateway is temporarily unavailable');
      }
      throw new AppError('PAYMENT_FAILED', 'Payment gateway rejected order creation');
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch (error) {
      throw new AppError('SERVICE_UNAVAILABLE', 'Invalid response from payment gateway', {
        cause: error,
      });
    }

    const parsed = razorpayOrderResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new AppError('SERVICE_UNAVAILABLE', 'Unexpected order response from payment gateway');
    }
    if (parsed.data.amount !== input.amountPaise || parsed.data.currency !== input.currency) {
      throw new AppError('PAYMENT_FAILED', 'Payment gateway returned mismatched order amount');
    }

    return {
      gatewayOrderId: parsed.data.id,
      amountPaise: parsed.data.amount,
      currency: parsed.data.currency,
      status: parsed.data.status,
      rawResponseRedacted: {
        id: parsed.data.id,
        amount: parsed.data.amount,
        currency: parsed.data.currency,
        status: parsed.data.status,
        ...(parsed.data.receipt ? { receipt: parsed.data.receipt } : {}),
        ...(parsed.data.created_at ? { created_at: parsed.data.created_at } : {}),
      },
    };
  }

  verifyCheckoutSignature(input: {
    gatewayOrderId: string;
    gatewayPaymentId: string;
    signature: string;
  }): boolean {
    return verifyHmacSha256Hex(
      `${input.gatewayOrderId}|${input.gatewayPaymentId}`,
      input.signature,
      this.keySecret,
    );
  }

  verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
    return verifyHmacSha256Hex(rawBody, signature, this.webhookSecret);
  }
}

export class FakeRazorpayProvider implements PaymentGateway {
  readonly keyId: string;
  private readonly keySecret: string;
  private readonly webhookSecret: string;

  constructor(options?: { keyId?: string; keySecret?: string; webhookSecret?: string }) {
    this.keyId = options?.keyId ?? FAKE_RAZORPAY_KEY_ID;
    this.keySecret = options?.keySecret ?? FAKE_RAZORPAY_KEY_SECRET;
    this.webhookSecret = options?.webhookSecret ?? FAKE_RAZORPAY_WEBHOOK_SECRET;
  }

  createOrder(input: CreateGatewayOrderInput): Promise<CreateGatewayOrderResult> {
    const gatewayOrderId = `order_fake_${randomBytes(8).toString('hex')}`;
    return Promise.resolve({
      gatewayOrderId,
      amountPaise: input.amountPaise,
      currency: input.currency,
      status: 'created',
      rawResponseRedacted: {
        id: gatewayOrderId,
        amount: input.amountPaise,
        currency: input.currency,
        status: 'created',
        receipt: input.receipt,
      },
    });
  }

  verifyCheckoutSignature(input: {
    gatewayOrderId: string;
    gatewayPaymentId: string;
    signature: string;
  }): boolean {
    return verifyHmacSha256Hex(
      `${input.gatewayOrderId}|${input.gatewayPaymentId}`,
      input.signature,
      this.keySecret,
    );
  }

  verifyWebhookSignature(rawBody: Buffer | string, signature: string): boolean {
    return verifyHmacSha256Hex(rawBody, signature, this.webhookSecret);
  }
}
