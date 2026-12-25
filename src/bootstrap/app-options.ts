import type { Logger } from 'pino';
import type { Env } from '@/config/env.js';
import type { AdminConfigService, AdminOpsService } from '@/modules/admin/index.js';
import type { AuthService } from '@/modules/auth/auth.service.js';
import type { LoginService } from '@/modules/auth/login.service.js';
import type { SessionRevocations } from '@/modules/auth/session-revocations.js';
import type { BookingApprovalService } from '@/modules/bookings/booking-approval.service.js';
import type { BookingCompletionService } from '@/modules/bookings/booking-completion.service.js';
import type { BookingQuoteService } from '@/modules/bookings/booking-quote.service.js';
import type { BookingService } from '@/modules/bookings/booking.service.js';
import type { DriverCancellationService } from '@/modules/bookings/driver-cancellation.service.js';
import type { PassengerCancellationService } from '@/modules/bookings/passenger-cancellation.service.js';
import type { PickupVerificationService } from '@/modules/bookings/pickup-verification.service.js';
import type { DocumentService } from '@/modules/driver/document.service.js';
import type { DriverService } from '@/modules/driver/driver.service.js';
import type { MapsCache } from '@/modules/maps/maps-cache.js';
import type { MapsService } from '@/modules/maps/maps.service.js';
import type { TopupService } from '@/modules/payments/topup.service.js';
import type { WebhookService } from '@/modules/payments/webhook.service.js';
import type { PayoutService } from '@/modules/payouts/payout.service.js';
import type { ReviewService as RideReviewService } from '@/modules/reviews/index.js';
import type { RecurringRideService } from '@/modules/rides/recurring-ride.service.js';
import type { RideService } from '@/modules/rides/ride.service.js';
import type { RideSearchService } from '@/modules/rides/search-availability.service.js';
import type { SosService } from '@/modules/sos/sos.service.js';
import type { SupportTicketService } from '@/modules/support/support-ticket.service.js';
import type { TrackingAuthService } from '@/modules/tracking/tracking-auth.service.js';
import type { ProfileService } from '@/modules/users/profile.service.js';
import type { VehicleService } from '@/modules/vehicles/vehicle.service.js';
import type { MalwareScanner } from '@/services/malware-scan.js';
import type { MapsProvider } from '@/services/maps/index.js';
import type { PaymentGateway } from '@/services/payments/index.js';
import type { PayoutGateway } from '@/services/payments/razorpayx-provider.js';
import type { RateLimiter } from '@/services/rate-limiter.js';
import type { SmsProvider } from '@/services/sms/sms-provider.js';
import type { ObjectStorage } from '@/services/storage/object-storage.js';
import type { ReadinessCheck } from '@/types/health.js';

/** Optional dependency overrides accepted by `createApp` for integration and unit tests. */
export interface CreateAppOptions {
  /** Logger used for access logs. Defaults to the process-wide logger. */
  logger?: Logger;
  /** Validated configuration. Defaults to the process environment. */
  env?: Env;
  /** Dependencies reported by `GET /health/ready`. Defaults to MongoDB and Redis. */
  readinessChecks?: readonly ReadinessCheck[];
  /** Counter store for route rate limits. Defaults to Redis. */
  rateLimiter?: RateLimiter;
  /** SMS gateway. Defaults to `SMS_PROVIDER`. */
  smsProvider?: SmsProvider;
  /** Replaces the OTP auth service. */
  authService?: AuthService;
  /** Replaces the sign-in, refresh, and sign-out service. */
  loginService?: LoginService;
  /** Store of revoked sessions. Defaults to Redis. */
  sessionRevocations?: SessionRevocations;
  /** Replaces the user profile service. */
  profileService?: ProfileService;
  /** Replaces the driver profile service. */
  driverService?: DriverService;
  /** Private file storage. Defaults to `STORAGE_PROVIDER`. */
  objectStorage?: ObjectStorage;
  /** Checks uploads for malware. Defaults to `NoopMalwareScanner`. */
  malwareScanner?: MalwareScanner;
  /** Replaces the KYC document service. */
  documentService?: DocumentService;
  /** Replaces the vehicle service. */
  vehicleService?: VehicleService;
  /** Maps provider. Defaults to `MAPS_PROVIDER` with Redis breaker and quota tracking. */
  mapsProvider?: MapsProvider;
  /** Cache for Maps responses. Defaults to Redis cache-aside. */
  mapsCache?: MapsCache;
  /** Replaces the maps service. */
  mapsService?: MapsService;
  /** Replaces the ride service. */
  rideService?: RideService;
  /** Replaces the recurring ride service. */
  recurringRideService?: RecurringRideService;
  /** Replaces the ride search service. */
  rideSearchService?: RideSearchService;
  /** Payment gateway (Razorpay or fake). Defaults to `PAYMENTS_PROVIDER`. */
  paymentGateway?: PaymentGateway;
  /** Replaces the top-up service. */
  topupService?: TopupService;
  /** Replaces the Razorpay webhook service. */
  webhookService?: WebhookService;
  /** Replaces the booking quote service. */
  bookingQuoteService?: BookingQuoteService;
  /** Replaces the booking service. */
  bookingService?: BookingService;
  /** Replaces the booking approval service. */
  bookingApprovalService?: BookingApprovalService;
  /** Replaces the passenger cancellation service. */
  passengerCancellationService?: PassengerCancellationService;
  /** Replaces the driver cancellation service. */
  driverCancellationService?: DriverCancellationService;
  /** Replaces the pickup OTP verification service. */
  pickupVerificationService?: PickupVerificationService;
  /** Replaces the booking completion service. */
  bookingCompletionService?: BookingCompletionService;
  /** RazorpayX payout adapter. */
  payoutGateway?: PayoutGateway;
  /** Replaces the payout service. */
  payoutService?: PayoutService;
  /** Replaces the tracking authorization service. */
  trackingAuthService?: TrackingAuthService;
  /** Replaces the completed-ride reviews service. */
  rideReviewService?: RideReviewService;
  /** Replaces the support tickets service. */
  supportTicketService?: SupportTicketService;
  /** Replaces the SOS alerts service. */
  sosService?: SosService;
  /** Replaces the admin configuration service. */
  adminConfigService?: AdminConfigService;
  /** Replaces the admin operational service. */
  adminOpsService?: AdminOpsService;
}
