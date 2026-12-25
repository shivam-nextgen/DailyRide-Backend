import express, { type Express } from 'express';
import type { Logger } from 'pino';
import { checkDatabaseReadiness } from './config/database.js';
import { checkRedisReadiness, getRedis } from './config/redis.js';
import { registerSwagger } from './docs/swagger.js';
import { getEnv, type Env } from './config/env.js';
import { getLogger } from './config/logger.js';
import { errorHandler } from './middlewares/error-handler.js';
import { createHttpLogger } from './middlewares/http-logger.js';
import { notFound } from './middlewares/not-found.js';
import { createAuthenticate } from './middlewares/authenticate.js';
import { createAuthenticateAdmin } from './middlewares/authenticate-admin.js';
import { createAdminAuthService } from './modules/admin/admin-auth.service.js';
import {
  createDefaultAdminConfigService,
  type AdminConfigService,
} from './modules/admin/admin-config.routes.js';
import {
  createDefaultAdminOpsService,
  type AdminOpsService,
} from './modules/admin/admin-ops.routes.js';
import { createAdminTokenService } from './modules/admin/admin-token.js';
import { createReviewService } from './modules/driver/review.service.js';
import { createDocumentService, type DocumentService } from './modules/driver/document.service.js';
import { createDriverService, type DriverService } from './modules/driver/driver.service.js';
import { createVehicleService, type VehicleService } from './modules/vehicles/vehicle.service.js';
import { getActiveCityConfig } from './modules/city-config/city-config.service.js';
import { RedisMapsCache, type MapsCache } from './modules/maps/maps-cache.js';
import { createMapsService, type MapsService } from './modules/maps/maps.service.js';
import {
  createBookingApprovalService,
  type BookingApprovalService,
} from './modules/bookings/booking-approval.service.js';
import {
  createBookingQuoteService,
  type BookingQuoteService,
} from './modules/bookings/booking-quote.service.js';
import { createBookingService, type BookingService } from './modules/bookings/booking.service.js';
import {
  createDriverCancellationService,
  type DriverCancellationService,
} from './modules/bookings/driver-cancellation.service.js';
import {
  createPassengerCancellationService,
  type PassengerCancellationService,
} from './modules/bookings/passenger-cancellation.service.js';
import {
  createBookingCompletionService,
  type BookingCompletionService,
} from './modules/bookings/booking-completion.service.js';
import {
  createPickupVerificationService,
  type PickupVerificationService,
} from './modules/bookings/pickup-verification.service.js';
import { createWalletHoldService } from './modules/wallet/wallet-hold.service.js';
import { createRedisLocationStore } from './modules/tracking/location-ingestion.service.js';
import {
  createTrackingAuthService,
  type TrackingAuthService,
} from './modules/tracking/tracking-auth.service.js';
import { createTopupService, type TopupService } from './modules/payments/topup.service.js';
import { createPayoutAccountService } from './modules/payouts/payout-account.service.js';
import { createPayoutService, type PayoutService } from './modules/payouts/payout.service.js';
import { createOnboardingSummaryService } from './modules/driver/onboarding-summary.service.js';
import {
  createReviewService as createRideReviewService,
  type ReviewService as RideReviewService,
} from './modules/reviews/review.service.js';
import {
  createSupportTicketService,
  type SupportTicketService,
} from './modules/support/support-ticket.service.js';
import { createSosService, type SosService } from './modules/sos/sos.service.js';
import { createWebhookService, type WebhookService } from './modules/payments/webhook.service.js';
import { createWalletService } from './modules/wallet/wallet.service.js';
import { createCapacityService } from './modules/capacity/capacity.service.js';
import { createCandidateSearchService } from './modules/rides/candidate-search.service.js';
import {
  createRecurringRideService,
  type RecurringRideService,
} from './modules/rides/recurring-ride.service.js';
import { createRideService, type RideService } from './modules/rides/ride.service.js';
import {
  createRideSearchService,
  type RideSearchService,
} from './modules/rides/search-availability.service.js';
import { createServiceAreaEligibilityService } from './modules/service-areas/eligibility.service.js';
import { createProfileService, type ProfileService } from './modules/users/profile.service.js';
import { createRateLimiter } from './middlewares/rate-limit.js';
import { requestContext } from './middlewares/request-context.js';
import { createCors, createHelmet } from './middlewares/security.js';
import type { ReadinessCheck } from './modules/health/health.routes.js';
import { createAccessTokenService } from './modules/auth/access-token.js';
import { createAuthService, type AuthService } from './modules/auth/auth.service.js';
import { createLoginService, type LoginService } from './modules/auth/login.service.js';
import {
  RedisSessionRevocations,
  type SessionRevocations,
} from './modules/auth/session-revocations.js';
import { createSessionService } from './modules/auth/session.service.js';
import { createRouteRegistry, mountRoutes, normalizePrefix } from './modules/index.js';
import { RedisRateLimiter, type RateLimiter } from './services/rate-limiter.js';
import { NoopMalwareScanner, type MalwareScanner } from './services/malware-scan.js';
import {
  createMapsProvider,
  RedisCircuitBreaker,
  RedisMapsQuotaObserver,
  type MapsProvider,
} from './services/maps/index.js';
import { createPaymentGateway, type PaymentGateway } from './services/payments/index.js';
import {
  FakeRazorpayXProvider,
  type PayoutGateway,
} from './services/payments/razorpayx-provider.js';
import { getSmsProvider } from './services/sms/index.js';
import { getObjectStorage } from './services/storage/index.js';
import type { ObjectStorage } from './services/storage/object-storage.js';
import { parseDataKey } from './utils/field-encryption.js';
import { durationToSeconds } from './utils/duration.js';
import type { SmsProvider } from './services/sms/sms-provider.js';

export interface CreateAppOptions {
  /** Logger used for access logs. Defaults to the process-wide logger. Tests inject their own. */
  logger?: Logger;
  /** Validated configuration. Defaults to the process environment. Tests inject their own. */
  env?: Env;
  /** Dependencies reported by GET /health/ready. Defaults to MongoDB and Redis. */
  readinessChecks?: readonly ReadinessCheck[];
  /** Counter store for the login limits. Defaults to Redis. Tests inject an in-memory one. */
  rateLimiter?: RateLimiter;
  /** SMS gateway. Defaults to the one chosen by SMS_PROVIDER. */
  smsProvider?: SmsProvider;
  /** Replaces the whole login service. For tests of other layers. */
  authService?: AuthService;
  /** Replaces the sign-in, refresh and sign-out service. For tests of other layers. */
  loginService?: LoginService;
  /** Store of ended sessions. Defaults to Redis. Tests inject an in-memory one. */
  sessionRevocations?: SessionRevocations;
  /** Replaces the profile service. For tests of other layers. */
  profileService?: ProfileService;
  /** Replaces the driver service. For tests of other layers. */
  driverService?: DriverService;
  /** Private file storage. Defaults to the one chosen by STORAGE_PROVIDER. Tests inject the in-memory one. */
  objectStorage?: ObjectStorage;
  /** Checks uploads for malware. Defaults to none (files are stored as unscanned). */
  malwareScanner?: MalwareScanner;
  /** Replaces the document service. For tests of other layers. */
  documentService?: DocumentService;
  /** Replaces the vehicle service. For tests of other layers. */
  vehicleService?: VehicleService;
  /** Maps provider. Defaults to the one chosen by MAPS_PROVIDER with Redis breaker & quota tracking. */
  mapsProvider?: MapsProvider;
  /** Cache for Maps responses. Defaults to Redis cache-aside. Tests inject an in-memory one. */
  mapsCache?: MapsCache;
  /** Replaces the maps service. For tests of other layers. */
  mapsService?: MapsService;
  /** Replaces the ride service. For tests of other layers. */
  rideService?: RideService;
  /** Replaces the recurring ride service. For tests of other layers. */
  recurringRideService?: RecurringRideService;
  /** Replaces the ride search service. For tests of other layers. */
  rideSearchService?: RideSearchService;
  /** Payment gateway (Razorpay or fake). Defaults to PAYMENTS_PROVIDER. */
  paymentGateway?: PaymentGateway;
  /** Replaces the top-up service. For tests of other layers. */
  topupService?: TopupService;
  /** Replaces the Razorpay webhook service. For tests of other layers. */
  webhookService?: WebhookService;
  /** Replaces the booking quote service. For tests of other layers. */
  bookingQuoteService?: BookingQuoteService;
  /** Replaces the booking service. For tests of other layers. */
  bookingService?: BookingService;
  /** Replaces the booking approval service. For tests of other layers. */
  bookingApprovalService?: BookingApprovalService;
  /** Replaces the passenger cancellation service. For tests of other layers. */
  passengerCancellationService?: PassengerCancellationService;
  /** Replaces the driver cancellation service. For tests of other layers. */
  driverCancellationService?: DriverCancellationService;
  /** Replaces the pickup OTP verification service. For tests of other layers. */
  pickupVerificationService?: PickupVerificationService;
  /** Replaces the booking completion service. For tests of other layers. */
  bookingCompletionService?: BookingCompletionService;
  /** RazorpayX payout adapter. Defaults to fake adapter until live RazorpayX integration is wired. */
  payoutGateway?: PayoutGateway;
  /** Replaces the payout service. For tests of other layers. */
  payoutService?: PayoutService;
  /** Replaces the tracking authorization service. For tests of other layers. */
  trackingAuthService?: TrackingAuthService;
  /** Replaces the completed-ride reviews service. For tests of other layers. */
  rideReviewService?: RideReviewService;
  /** Replaces the support tickets service. For tests of other layers. */
  supportTicketService?: SupportTicketService;
  /** Replaces the SOS alerts service. For tests of other layers. */
  sosService?: SosService;
  /** Replaces the admin config service (cities, zones, city config, booking settings). */
  adminConfigService?: AdminConfigService;
  /** Replaces the admin operational service (rides/bookings lookup, review moderation). */
  adminOpsService?: AdminOpsService;
}

/**
 * Creates and configures the Express application.
 * This function never calls listen(); server.ts owns startup and shutdown.
 * Feature routers are registered in modules/index.ts.
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const env = options.env ?? getEnv();
  const app = express();
  app.disable('x-powered-by');
  // Number of reverse proxies in front of the app. Controls req.ip and therefore rate limiting.
  app.set('trust proxy', env.TRUST_PROXY);

  // Request ID first so every later middleware and log line can use it.
  app.use(requestContext);
  app.use(createHttpLogger(options.logger ?? getLogger()));

  // Security baseline: headers, CORS allowlist, rate limit, then body parsing with a size cap.
  // Raw-body webhook route (Razorpay, F04) MUST be mounted before express.json().
  app.use(createHelmet({ upgradeInsecureRequests: env.NODE_ENV === 'production' }));
  app.use(createCors(env.CORS_ALLOWED_ORIGINS));
  app.use(createRateLimiter({ windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX }));
  app.use(
    `${normalizePrefix(env.API_PREFIX)}/payments/webhook`,
    express.raw({ type: 'application/json', limit: '256kb' }),
  );
  app.use(express.json({ limit: env.BODY_LIMIT }));

  // All feature routers are registered in modules/index.ts, mounted here, and checked against
  // openapi.yaml by `npm run openapi:coverage`.
  const readinessChecks: readonly ReadinessCheck[] = options.readinessChecks ?? [
    { name: 'mongodb', check: checkDatabaseReadiness },
    { name: 'redis', check: () => checkRedisReadiness() },
  ];
  const limiter = options.rateLimiter ?? new RedisRateLimiter(() => getRedis());
  const authService =
    options.authService ??
    createAuthService({
      sms: options.smsProvider ?? getSmsProvider(env),
      limiter,
      config: {
        otpTtlMinutes: env.OTP_TTL_MIN,
        maxAttempts: env.OTP_MAX_ATTEMPTS,
        resendSeconds: env.OTP_RESEND_SECONDS,
        sendLimitPerHour: env.OTP_SEND_LIMIT_PER_HOUR,
        hashSecret: env.OTP_HASH_SECRET,
      },
    });
  const accessTtlSeconds = durationToSeconds(env.JWT_ACCESS_TTL);
  const accessTokens = createAccessTokenService({
    secret: env.JWT_ACCESS_SECRET,
    ttlSeconds: accessTtlSeconds,
  });
  const revocations = options.sessionRevocations ?? new RedisSessionRevocations(() => getRedis());
  const loginService =
    options.loginService ??
    createLoginService({
      otp: authService,
      sessions: createSessionService({
        accessTokens,
        revocations,
        config: {
          accessTtlSeconds,
          refreshTtlSeconds: durationToSeconds(env.JWT_REFRESH_TTL),
          refreshHashSecret: env.JWT_REFRESH_SECRET,
        },
      }),
    });
  const authenticate = createAuthenticate({ accessTokens, revocations });
  const driverService = options.driverService ?? createDriverService();
  const vehicleService = options.vehicleService ?? createVehicleService({ driver: driverService });
  const storage = options.objectStorage ?? getObjectStorage(env);
  const scanner = options.malwareScanner ?? new NoopMalwareScanner();
  const encryptionKey = parseDataKey(env.DATA_ENCRYPTION_KEY);
  const documentService =
    options.documentService ??
    createDocumentService({
      storage,
      scanner,
      driver: driverService,
      vehicles: vehicleService,
      encryptionKey,
      signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
    });
  const adminTokens = createAdminTokenService({
    secret: env.ADMIN_JWT_SECRET,
    ttlSeconds: durationToSeconds(env.ADMIN_ACCESS_TTL),
  });
  const adminAuthService = createAdminAuthService({ tokens: adminTokens, limiter });
  const mapsProvider =
    options.mapsProvider ??
    createMapsProvider(env, {
      dependencies: {
        circuitBreaker: new RedisCircuitBreaker(() => getRedis()),
        quota: new RedisMapsQuotaObserver(() => getRedis(), {
          ...(env.MAPS_DAILY_LIMIT === undefined
            ? {}
            : { dailyLimits: { total: env.MAPS_DAILY_LIMIT } }),
        }),
      },
    });
  const mapsCache = options.mapsCache ?? new RedisMapsCache(() => getRedis());
  const mapsService =
    options.mapsService ?? createMapsService({ provider: mapsProvider, cache: mapsCache });
  const eligibilityService = createServiceAreaEligibilityService();
  const capacityService = createCapacityService();
  const walletService = createWalletService();
  const walletHoldService = createWalletHoldService({ wallet: walletService });
  const driverCancellationService =
    options.driverCancellationService ??
    createDriverCancellationService({
      capacity: capacityService,
      walletHolds: walletHoldService,
    });
  const rideService =
    options.rideService ??
    createRideService({
      driver: driverService,
      vehicles: vehicleService,
      maps: mapsProvider,
      eligibility: eligibilityService,
      getCityConfig: getActiveCityConfig,
      initializeRideSegments: (input) => capacityService.initializeRideSegments(input),
      cancelRideBookings: (input) => driverCancellationService.cancelRideBookings(input),
    });
  const recurringRideService =
    options.recurringRideService ??
    createRecurringRideService({
      driver: driverService,
      vehicles: vehicleService,
      maps: mapsProvider,
      eligibility: eligibilityService,
      getCityConfig: getActiveCityConfig,
    });
  const profileService =
    options.profileService ??
    createProfileService({
      storage,
      scanner,
      signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
    });
  const candidateSearchService = createCandidateSearchService({
    eligibility: eligibilityService,
    getCityConfig: getActiveCityConfig,
  });
  const rideSearchService =
    options.rideSearchService ??
    createRideSearchService({
      candidates: candidateSearchService,
      capacity: capacityService,
      canIncludeWomenOnly: async (passengerId) =>
        (await profileService.get(passengerId)).gender === 'female',
    });
  const paymentGateway = options.paymentGateway ?? createPaymentGateway(env);
  const topupService =
    options.topupService ?? createTopupService({ gateway: paymentGateway, wallet: walletService });
  const webhookService =
    options.webhookService ??
    createWebhookService({ gateway: paymentGateway, wallet: walletService });
  const bookingQuoteService =
    options.bookingQuoteService ??
    createBookingQuoteService({
      capacity: capacityService,
      wallet: walletService,
      canIncludeWomenOnly: async (passengerId) =>
        (await profileService.get(passengerId)).gender === 'female',
    });
  const bookingService =
    options.bookingService ??
    createBookingService({
      quotes: bookingQuoteService,
      capacity: capacityService,
      walletHolds: walletHoldService,
      canIncludeWomenOnly: async (passengerId) =>
        (await profileService.get(passengerId)).gender === 'female',
    });
  const bookingApprovalService =
    options.bookingApprovalService ??
    createBookingApprovalService({
      capacity: capacityService,
      walletHolds: walletHoldService,
    });
  const passengerCancellationService =
    options.passengerCancellationService ??
    createPassengerCancellationService({
      capacity: capacityService,
      walletHolds: walletHoldService,
    });
  const pickupVerificationService =
    options.pickupVerificationService ??
    createPickupVerificationService({ otpHashSecret: env.OTP_HASH_SECRET });
  const bookingCompletionService =
    options.bookingCompletionService ?? createBookingCompletionService();
  const payoutGateway = options.payoutGateway ?? new FakeRazorpayXProvider();
  const payoutService =
    options.payoutService ?? createPayoutService({ wallet: walletService, gateway: payoutGateway });
  const payoutAccountService = createPayoutAccountService({ encryptionKey });
  const onboardingSummaryService = createOnboardingSummaryService({
    payoutAccounts: payoutAccountService,
  });
  const trackingAuthService =
    options.trackingAuthService ??
    createTrackingAuthService({ hotStore: createRedisLocationStore(() => getRedis()) });
  const rideReviewService = options.rideReviewService ?? createRideReviewService();
  const supportTicketService = options.supportTicketService ?? createSupportTicketService();
  const sosService = options.sosService ?? createSosService();
  const adminConfigService = options.adminConfigService ?? createDefaultAdminConfigService();
  const adminOpsService =
    options.adminOpsService ??
    createDefaultAdminOpsService({ reviews: rideReviewService, support: supportTicketService });
  const authenticateAdmin = createAuthenticateAdmin({ tokens: adminTokens });
  mountRoutes(
    app,
    createRouteRegistry({
      readinessChecks,
      auth: {
        service: authService,
        login: loginService,
        authenticate,
        limiter,
        ipLimitPerMinute: env.AUTH_IP_LIMIT_PER_MINUTE,
        refreshIpLimitPerMinute: env.REFRESH_IP_LIMIT_PER_MINUTE,
      },
      users: {
        profile: profileService,
        authenticate,
        signAccessToken: (claims) => accessTokens.sign(claims),
        limiter,
        uploadsPerHour: env.DOCUMENT_UPLOAD_LIMIT_PER_HOUR,
      },
      driver: { driver: driverService, onboarding: onboardingSummaryService, authenticate },
      vehicles: { vehicles: vehicleService, authenticate },
      maps: {
        maps: mapsService,
        authenticate,
        limiter,
        rateLimitPerMinute: env.MAPS_RATE_LIMIT_PER_MINUTE,
      },
      rides: {
        rides: rideService,
        recurringRides: recurringRideService,
        search: rideSearchService,
        authenticate,
      },
      payments: { topups: topupService, webhooks: webhookService, authenticate },
      bookings: {
        quotes: bookingQuoteService,
        bookings: bookingService,
        approvals: bookingApprovalService,
        passengerCancellations: passengerCancellationService,
        driverCancellations: driverCancellationService,
        pickupVerification: pickupVerificationService,
        completion: bookingCompletionService,
        trackingAuth: trackingAuthService,
        authenticate,
      },
      payouts: {
        payouts: payoutService,
        payoutAccounts: payoutAccountService,
        authenticate,
      },
      reviews: { reviews: rideReviewService, authenticate },
      support: { support: supportTicketService, authenticate, authenticateAdmin },
      sos: { sos: sosService, authenticate, authenticateAdmin },
      adminAuth: {
        service: adminAuthService,
        authenticateAllowingPasswordChange: createAuthenticateAdmin(
          { tokens: adminTokens },
          { allowPasswordChangePending: true },
        ),
        limiter,
        ipLimitPerMinute: env.AUTH_IP_LIMIT_PER_MINUTE,
      },
      adminConfig: {
        config: adminConfigService,
        authenticateAdmin,
      },
      adminOps: {
        ops: adminOpsService,
        authenticateAdmin,
      },
      driverReview: {
        review: createReviewService({
          storage,
          driver: driverService,
          vehicles: vehicleService,
          encryptionKey,
          signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
        }),
        authenticateAdmin,
      },
      driverDocuments: {
        documents: documentService,
        authenticate,
        limiter,
        uploadsPerHour: env.DOCUMENT_UPLOAD_LIMIT_PER_HOUR,
      },
    }),
    env.API_PREFIX,
  );

  // OpenAPI docs: /docs and /docs.json. Disabled by default in production (SWAGGER_ENABLED).
  registerSwagger(app, { enabled: env.SWAGGER_ENABLED, apiPrefix: env.API_PREFIX });

  // notFound and errorHandler must stay last, in this order.
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
