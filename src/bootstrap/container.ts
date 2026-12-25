import { checkDatabaseReadiness } from '@/config/database.js';
import type { Env } from '@/config/env.js';
import { checkRedisReadiness, getRedis } from '@/config/redis.js';
import { createAuthenticateAdmin } from '@/middlewares/authenticate-admin.js';
import { createAuthenticate } from '@/middlewares/authenticate.js';
import {
  createAdminAuthService,
  createAdminTokenService,
  createDefaultAdminConfigService,
  createDefaultAdminOpsService,
} from '@/modules/admin/index.js';
import { createAccessTokenService } from '@/modules/auth/access-token.js';
import { createAuthService } from '@/modules/auth/auth.service.js';
import { createLoginService } from '@/modules/auth/login.service.js';
import { RedisSessionRevocations } from '@/modules/auth/session-revocations.js';
import { createSessionService } from '@/modules/auth/session.service.js';
import { createBookingApprovalService } from '@/modules/bookings/booking-approval.service.js';
import { createBookingCompletionService } from '@/modules/bookings/booking-completion.service.js';
import { createBookingQuoteService } from '@/modules/bookings/booking-quote.service.js';
import { createBookingService } from '@/modules/bookings/booking.service.js';
import { createDriverCancellationService } from '@/modules/bookings/driver-cancellation.service.js';
import { createPassengerCancellationService } from '@/modules/bookings/passenger-cancellation.service.js';
import { createPickupVerificationService } from '@/modules/bookings/pickup-verification.service.js';
import { createCapacityService } from '@/modules/capacity/capacity.service.js';
import { getActiveCityConfig } from '@/modules/city-config/city-config.service.js';
import { createDocumentService } from '@/modules/driver/document.service.js';
import { createDriverService } from '@/modules/driver/driver.service.js';
import { createOnboardingSummaryService } from '@/modules/driver/onboarding-summary.service.js';
import { createReviewService } from '@/modules/driver/review.service.js';
import type { RouteRegistryDependencies } from '@/modules/index.js';
import { RedisMapsCache } from '@/modules/maps/maps-cache.js';
import { createMapsService } from '@/modules/maps/maps.service.js';
import { createTopupService } from '@/modules/payments/topup.service.js';
import { createWebhookService } from '@/modules/payments/webhook.service.js';
import { createPayoutAccountService } from '@/modules/payouts/payout-account.service.js';
import { createPayoutService } from '@/modules/payouts/payout.service.js';
import { createReviewService as createRideReviewService } from '@/modules/reviews/index.js';
import { createCandidateSearchService } from '@/modules/rides/candidate-search.service.js';
import { createRecurringRideService } from '@/modules/rides/recurring-ride.service.js';
import { createRideService } from '@/modules/rides/ride.service.js';
import { createRideSearchService } from '@/modules/rides/search-availability.service.js';
import { createServiceAreaEligibilityService } from '@/modules/service-areas/eligibility.service.js';
import { createSosService } from '@/modules/sos/sos.service.js';
import { createSupportTicketService } from '@/modules/support/support-ticket.service.js';
import { createRedisLocationStore } from '@/modules/tracking/location-ingestion.service.js';
import { createTrackingAuthService } from '@/modules/tracking/tracking-auth.service.js';
import { createProfileService } from '@/modules/users/profile.service.js';
import { createVehicleService } from '@/modules/vehicles/vehicle.service.js';
import { createWalletHoldService } from '@/modules/wallet/wallet-hold.service.js';
import { createWalletService } from '@/modules/wallet/wallet.service.js';
import { NoopMalwareScanner } from '@/services/malware-scan.js';
import {
  RedisCircuitBreaker,
  RedisMapsQuotaObserver,
  createMapsProvider,
} from '@/services/maps/index.js';
import { createPaymentGateway } from '@/services/payments/index.js';
import { FakeRazorpayXProvider } from '@/services/payments/razorpayx-provider.js';
import { RedisRateLimiter } from '@/services/rate-limiter.js';
import { getSmsProvider } from '@/services/sms/index.js';
import { getObjectStorage } from '@/services/storage/index.js';
import type { ReadinessCheck } from '@/types/health.js';
import { durationToSeconds } from '@/utils/duration.js';
import { parseDataKey } from '@/utils/field-encryption.js';
import type { CreateAppOptions } from './app-options.js';

/** Builds shared stateless infrastructure adapters (Redis rate limiter, storage, maps, payment gateways). */
function createInfrastructure(env: Env, options: CreateAppOptions) {
  const readinessChecks: readonly ReadinessCheck[] = options.readinessChecks ?? [
    { name: 'mongodb', check: checkDatabaseReadiness },
    { name: 'redis', check: () => checkRedisReadiness() },
  ];
  const limiter = options.rateLimiter ?? new RedisRateLimiter(() => getRedis());
  const storage = options.objectStorage ?? getObjectStorage(env);
  const scanner = options.malwareScanner ?? new NoopMalwareScanner();
  const encryptionKey = parseDataKey(env.DATA_ENCRYPTION_KEY);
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
  const paymentGateway = options.paymentGateway ?? createPaymentGateway(env);
  const payoutGateway = options.payoutGateway ?? new FakeRazorpayXProvider();

  return {
    readinessChecks,
    limiter,
    storage,
    scanner,
    encryptionKey,
    mapsProvider,
    mapsCache,
    paymentGateway,
    payoutGateway,
  };
}

/** Assembles all feature module services and router dependencies for `mountRoutes`. */
export function buildRouteRegistryDependencies(
  env: Env,
  options: CreateAppOptions,
): RouteRegistryDependencies {
  const infra = createInfrastructure(env, options);

  // --- Auth & Users ---
  const authService =
    options.authService ??
    createAuthService({
      sms: options.smsProvider ?? getSmsProvider(env),
      limiter: infra.limiter,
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
  const profileService =
    options.profileService ??
    createProfileService({
      storage: infra.storage,
      scanner: infra.scanner,
      signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
    });

  // --- Driver, Vehicles & KYC ---
  const driverService = options.driverService ?? createDriverService();
  const vehicleService = options.vehicleService ?? createVehicleService({ driver: driverService });
  const documentService =
    options.documentService ??
    createDocumentService({
      storage: infra.storage,
      scanner: infra.scanner,
      driver: driverService,
      vehicles: vehicleService,
      encryptionKey: infra.encryptionKey,
      signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
    });
  const payoutAccountService = createPayoutAccountService({ encryptionKey: infra.encryptionKey });
  const onboardingSummaryService = createOnboardingSummaryService({
    payoutAccounts: payoutAccountService,
  });

  // --- Wallet, Payments & Payouts ---
  const walletService = createWalletService();
  const walletHoldService = createWalletHoldService({ wallet: walletService });
  const topupService =
    options.topupService ??
    createTopupService({ gateway: infra.paymentGateway, wallet: walletService });
  const webhookService =
    options.webhookService ??
    createWebhookService({ gateway: infra.paymentGateway, wallet: walletService });
  const payoutService =
    options.payoutService ??
    createPayoutService({ wallet: walletService, gateway: infra.payoutGateway });

  // --- Rides, Capacity, Maps & Bookings ---
  const mapsService =
    options.mapsService ??
    createMapsService({ provider: infra.mapsProvider, cache: infra.mapsCache });
  const eligibilityService = createServiceAreaEligibilityService();
  const capacityService = createCapacityService();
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
      maps: infra.mapsProvider,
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
      maps: infra.mapsProvider,
      eligibility: eligibilityService,
      getCityConfig: getActiveCityConfig,
    });
  const canIncludeWomenOnly = async (passengerId: string) =>
    (await profileService.get(passengerId)).gender === 'female';
  const candidateSearchService = createCandidateSearchService({
    eligibility: eligibilityService,
    getCityConfig: getActiveCityConfig,
  });
  const rideSearchService =
    options.rideSearchService ??
    createRideSearchService({
      candidates: candidateSearchService,
      capacity: capacityService,
      canIncludeWomenOnly,
    });
  const bookingQuoteService =
    options.bookingQuoteService ??
    createBookingQuoteService({
      capacity: capacityService,
      wallet: walletService,
      canIncludeWomenOnly,
    });
  const bookingService =
    options.bookingService ??
    createBookingService({
      quotes: bookingQuoteService,
      capacity: capacityService,
      walletHolds: walletHoldService,
      canIncludeWomenOnly,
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
  const trackingAuthService =
    options.trackingAuthService ??
    createTrackingAuthService({ hotStore: createRedisLocationStore(() => getRedis()) });

  // --- Trust, Support & Admin ---
  const rideReviewService = options.rideReviewService ?? createRideReviewService();
  const supportTicketService = options.supportTicketService ?? createSupportTicketService();
  const sosService = options.sosService ?? createSosService();
  const adminTokens = createAdminTokenService({
    secret: env.ADMIN_JWT_SECRET,
    ttlSeconds: durationToSeconds(env.ADMIN_ACCESS_TTL),
  });
  const adminAuthService = createAdminAuthService({ tokens: adminTokens, limiter: infra.limiter });
  const authenticateAdmin = createAuthenticateAdmin({ tokens: adminTokens });
  const adminConfigService = options.adminConfigService ?? createDefaultAdminConfigService();
  const adminOpsService =
    options.adminOpsService ??
    createDefaultAdminOpsService({ reviews: rideReviewService, support: supportTicketService });

  return {
    readinessChecks: infra.readinessChecks,
    auth: {
      service: authService,
      login: loginService,
      authenticate,
      limiter: infra.limiter,
      ipLimitPerMinute: env.AUTH_IP_LIMIT_PER_MINUTE,
      refreshIpLimitPerMinute: env.REFRESH_IP_LIMIT_PER_MINUTE,
    },
    users: {
      profile: profileService,
      authenticate,
      signAccessToken: (claims) => accessTokens.sign(claims),
      limiter: infra.limiter,
      uploadsPerHour: env.DOCUMENT_UPLOAD_LIMIT_PER_HOUR,
    },
    driver: { driver: driverService, onboarding: onboardingSummaryService, authenticate },
    vehicles: { vehicles: vehicleService, authenticate },
    maps: {
      maps: mapsService,
      authenticate,
      limiter: infra.limiter,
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
      limiter: infra.limiter,
      ipLimitPerMinute: env.AUTH_IP_LIMIT_PER_MINUTE,
    },
    adminConfig: { config: adminConfigService, authenticateAdmin },
    adminOps: { ops: adminOpsService, authenticateAdmin },
    driverReview: {
      review: createReviewService({
        storage: infra.storage,
        driver: driverService,
        vehicles: vehicleService,
        encryptionKey: infra.encryptionKey,
        signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
      }),
      authenticateAdmin,
    },
    driverDocuments: {
      documents: documentService,
      authenticate,
      limiter: infra.limiter,
      uploadsPerHour: env.DOCUMENT_UPLOAD_LIMIT_PER_HOUR,
    },
  };
}
