import { randomBytes, randomInt } from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
import type { AuthService } from '../../src/modules/auth/auth.service.js';
import type { SessionRevocations } from '../../src/modules/auth/session-revocations.js';
import type { MalwareScanner } from '../../src/services/malware-scan.js';
import type { MapsProvider } from '../../src/services/maps/maps-provider.js';
import type { MapsCache } from '../../src/modules/maps/maps-cache.js';
import type { RideService } from '../../src/modules/rides/ride.service.js';
import type { RideSearchService } from '../../src/modules/rides/search-availability.service.js';
import type { TopupService } from '../../src/modules/payments/topup.service.js';
import type { BookingQuoteService } from '../../src/modules/bookings/booking-quote.service.js';
import type { BookingApprovalService } from '../../src/modules/bookings/booking-approval.service.js';
import type { DriverCancellationService } from '../../src/modules/bookings/driver-cancellation.service.js';
import type { PassengerCancellationService } from '../../src/modules/bookings/passenger-cancellation.service.js';
import type { BookingCompletionService } from '../../src/modules/bookings/booking-completion.service.js';
import type { PayoutService } from '../../src/modules/payouts/payout.service.js';
import type { ReviewService } from '../../src/modules/reviews/review.service.js';
import type { SupportTicketService } from '../../src/modules/support/support-ticket.service.js';
import type { SosService } from '../../src/modules/sos/sos.service.js';
import type { AdminConfigService } from '../../src/modules/admin/admin-config.routes.js';
import type { AdminOpsService } from '../../src/modules/admin/admin-ops.routes.js';
import type { TrackingAuthService } from '../../src/modules/tracking/tracking-auth.service.js';
import type { PickupVerificationService } from '../../src/modules/bookings/pickup-verification.service.js';
import type { BookingService } from '../../src/modules/bookings/booking.service.js';
import type { WebhookService } from '../../src/modules/payments/webhook.service.js';
import type { PaymentGateway } from '../../src/services/payments/razorpay-provider.js';
import type { ObjectStorage } from '../../src/services/storage/object-storage.js';
import type { RateLimiter } from '../../src/services/rate-limiter.js';
import type { SmsProvider } from '../../src/services/sms/sms-provider.js';
import type { ReadinessCheck } from '../../src/modules/health/health.routes.js';
import { buildTestEnv } from './database.js';

/** A fake Indian mobile number in E.164 form. Never a real subscriber range in practice. */
export function uniqueMobile(): string {
  return `+9190${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
}

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}@example.test`;
}

/** A 24-character hex string shaped like a MongoDB ObjectId. */
export function fakeObjectId(): string {
  return randomBytes(12).toString('hex');
}

export interface TestAppOptions {
  /** Environment overrides, for example `{ RATE_LIMIT_MAX: '3' }`. */
  env?: Record<string, string>;
  readinessChecks?: readonly ReadinessCheck[];
  rateLimiter?: RateLimiter;
  smsProvider?: SmsProvider;
  authService?: AuthService;
  sessionRevocations?: SessionRevocations;
  objectStorage?: ObjectStorage;
  malwareScanner?: MalwareScanner;
  mapsProvider?: MapsProvider;
  mapsCache?: MapsCache;
  rideService?: RideService;
  rideSearchService?: RideSearchService;
  paymentGateway?: PaymentGateway;
  topupService?: TopupService;
  webhookService?: WebhookService;
  bookingQuoteService?: BookingQuoteService;
  bookingService?: BookingService;
  bookingApprovalService?: BookingApprovalService;
  passengerCancellationService?: PassengerCancellationService;
  driverCancellationService?: DriverCancellationService;
  pickupVerificationService?: PickupVerificationService;
  bookingCompletionService?: BookingCompletionService;
  payoutService?: PayoutService;
  trackingAuthService?: TrackingAuthService;
  rideReviewService?: ReviewService;
  supportTicketService?: SupportTicketService;
  sosService?: SosService;
  adminConfigService?: AdminConfigService;
  adminOpsService?: AdminOpsService;
}

/** Express app with test configuration and a silent logger. Does not listen on a port. */
export function createTestApp(options: TestAppOptions = {}): Express {
  return createApp({
    env: buildTestEnv(options.env),
    logger: createLogger({ level: 'silent' }),
    ...(options.readinessChecks ? { readinessChecks: options.readinessChecks } : {}),
    ...(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {}),
    ...(options.smsProvider ? { smsProvider: options.smsProvider } : {}),
    ...(options.authService ? { authService: options.authService } : {}),
    ...(options.sessionRevocations ? { sessionRevocations: options.sessionRevocations } : {}),
    ...(options.objectStorage ? { objectStorage: options.objectStorage } : {}),
    ...(options.malwareScanner ? { malwareScanner: options.malwareScanner } : {}),
    ...(options.mapsProvider ? { mapsProvider: options.mapsProvider } : {}),
    ...(options.mapsCache ? { mapsCache: options.mapsCache } : {}),
    ...(options.rideService ? { rideService: options.rideService } : {}),
    ...(options.rideSearchService ? { rideSearchService: options.rideSearchService } : {}),
    ...(options.paymentGateway ? { paymentGateway: options.paymentGateway } : {}),
    ...(options.topupService ? { topupService: options.topupService } : {}),
    ...(options.webhookService ? { webhookService: options.webhookService } : {}),
    ...(options.bookingQuoteService ? { bookingQuoteService: options.bookingQuoteService } : {}),
    ...(options.bookingService ? { bookingService: options.bookingService } : {}),
    ...(options.bookingApprovalService
      ? { bookingApprovalService: options.bookingApprovalService }
      : {}),
    ...(options.passengerCancellationService
      ? { passengerCancellationService: options.passengerCancellationService }
      : {}),
    ...(options.driverCancellationService
      ? { driverCancellationService: options.driverCancellationService }
      : {}),
    ...(options.pickupVerificationService
      ? { pickupVerificationService: options.pickupVerificationService }
      : {}),
    ...(options.bookingCompletionService
      ? { bookingCompletionService: options.bookingCompletionService }
      : {}),
    ...(options.payoutService ? { payoutService: options.payoutService } : {}),
    ...(options.trackingAuthService ? { trackingAuthService: options.trackingAuthService } : {}),
    ...(options.rideReviewService ? { rideReviewService: options.rideReviewService } : {}),
    ...(options.supportTicketService ? { supportTicketService: options.supportTicketService } : {}),
    ...(options.supportTicketService ? { supportTicketService: options.supportTicketService } : {}),
    ...(options.sosService ? { sosService: options.sosService } : {}),
    ...(options.sosService ? { sosService: options.sosService } : {}),
    ...(options.adminConfigService ? { adminConfigService: options.adminConfigService } : {}),
    ...(options.adminOpsService ? { adminOpsService: options.adminOpsService } : {}),
  });
}
