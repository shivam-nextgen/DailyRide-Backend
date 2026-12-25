import type { ClientSession } from 'mongoose';
import type { WalletDto, WalletService } from '@/modules/wallet/index.js';
import type { PaymentGateway } from '@/services/payments/razorpay-provider.js';
import type { Currency, GatewayPaymentStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { PaymentDocument } from '../models/payment.model.js';
import type {
  WebhookEventDocument,
  WebhookProcessingStatus,
} from '../models/webhook-event.model.js';

/** Minimum wallet top-up: ₹10.00 (1,000 paise). */
export const MIN_TOPUP_PAISE = 1_000;
/** Maximum single wallet top-up: ₹50,000.00 (5,000,000 paise). */
export const MAX_TOPUP_PAISE = 5_000_000;

/** Payment order/capture DTO returned to top-up clients. */
export interface PaymentDto {
  id: string;
  userId: string;
  purpose: 'wallet_topup' | 'other';
  gateway: 'razorpay';
  gatewayOrderId: string | null;
  gatewayPaymentId: string | null;
  amountPaise: number;
  currency: Currency;
  status: GatewayPaymentStatus;
  createdAt: string;
  updatedAt: string;
}

export type PaymentView = PaymentDto;

/** Input for creating an idempotent Razorpay top-up order. */
export interface CreateTopupOrderInput {
  userId: string;
  amountPaise: number;
  idempotencyKey: string;
}

/** Response returned after creating (or replaying) a wallet top-up order. */
export interface CreateTopupOrderResult {
  payment: PaymentDto;
  checkout: {
    keyId: string;
    orderId: string;
    amountPaise: number;
    currency: Currency;
  };
  replayed: boolean;
}

/** Input for verifying Razorpay checkout signature and crediting the passenger wallet. */
export interface VerifyTopupCheckoutInput {
  userId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  signature: string;
  session?: ClientSession | undefined;
}

/** Response returned after verifying a top-up checkout payment. */
export interface VerifyTopupCheckoutResult {
  payment: PaymentDto;
  wallet: WalletDto;
  replayed: boolean;
}

/** Persistence port for payment orders and captures. */
export interface PaymentStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findByIdempotencyKey(
    idempotencyKey: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null>;
  findOwnedByOrderId(
    userId: string,
    gatewayOrderId: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null>;
  createPendingTopup(input: {
    userId: string;
    amountPaise: number;
    currency: Currency;
    gatewayOrderId: string;
    idempotencyKey: string;
    rawResponseRedacted: Record<string, unknown>;
  }): Promise<PaymentDocument>;
  markCapturedIfPending(input: {
    paymentId: string;
    gatewayPaymentId: string;
    session: ClientSession;
  }): Promise<PaymentDocument | null>;
}

/** Dependencies injected into `createTopupService`. */
export interface TopupServiceDependencies {
  gateway: PaymentGateway;
  wallet: WalletService;
  store?: PaymentStore;
}

/** Public wallet top-up order creation and checkout verification service. */
export interface TopupService {
  createTopupOrder(input: CreateTopupOrderInput): Promise<CreateTopupOrderResult>;
  verifyTopupCheckout(input: VerifyTopupCheckoutInput): Promise<VerifyTopupCheckoutResult>;
}

/** Outcome reported by Razorpay webhook ingestion. */
export type WebhookHandlingOutcome = 'processed' | 'duplicate' | 'ignored';

/** Input accepted by `WebhookService.handleWebhook`. */
export interface HandleWebhookInput {
  rawBody: Buffer;
  signature: string;
  eventIdHeader?: string | undefined;
}

/** Result returned by `WebhookService.handleWebhook`. */
export interface HandleWebhookResult {
  eventId: string;
  eventType: string;
  outcome: WebhookHandlingOutcome;
  paymentId: string | null;
}

/** Allowlisted, PII-redacted fields extracted from a Razorpay webhook payload. */
export interface ParsedWebhookFields {
  eventType: string;
  orderId?: string | undefined;
  paymentId?: string | undefined;
  amountPaise?: number | undefined;
  currency?: string | undefined;
  status?: string | undefined;
  method?: string | undefined;
  failureReason?: string | undefined;
  redacted: Record<string, unknown>;
}

/** Persistence port for inbound webhook deduplication, payment transitions, and outbox writes. */
export interface WebhookStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findWebhookEvent(
    provider: 'razorpay',
    eventId: string,
    session?: ClientSession,
  ): Promise<WebhookEventDocument | null>;
  createWebhookEvent(input: {
    provider: 'razorpay';
    eventId: string;
    eventType: string;
    payloadHash: string;
    payloadRedacted: Record<string, unknown>;
    receivedAt: Date;
  }): Promise<WebhookEventDocument>;
  updateWebhookStatus(input: {
    eventDocId: string;
    processingStatus: WebhookProcessingStatus;
    processedAt?: Date | undefined;
    error?: string | undefined;
    incrementAttempt?: boolean | undefined;
    session?: ClientSession | undefined;
  }): Promise<void>;
  findPaymentByOrderId(
    gatewayOrderId: string,
    session?: ClientSession,
  ): Promise<PaymentDocument | null>;
  transitionPaymentStatus(input: {
    paymentId: string;
    fromStatuses: readonly PaymentDocument['status'][];
    toStatus: PaymentDocument['status'];
    gatewayPaymentId?: string | undefined;
    method?: string | undefined;
    failureReason?: string | undefined;
    session: ClientSession;
  }): Promise<PaymentDocument | null>;
  insertOutboxEventIdempotent(
    input: {
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      dedupeKey: string;
      payload: Record<string, unknown>;
    },
    session: ClientSession,
  ): Promise<void>;
}

/** Dependencies injected into `createWebhookService`. */
export interface WebhookServiceDependencies {
  gateway: PaymentGateway;
  wallet: WalletService;
  store?: WebhookStore;
  clock?: Clock;
}

/** Public webhook handler contract. */
export interface WebhookService {
  handleWebhook(input: HandleWebhookInput): Promise<HandleWebhookResult>;
}
