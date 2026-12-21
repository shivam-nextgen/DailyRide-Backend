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
import { createAdminTokenService } from './modules/admin/admin-token.js';
import { createReviewService } from './modules/driver/review.service.js';
import { createDocumentService, type DocumentService } from './modules/driver/document.service.js';
import { createDriverService, type DriverService } from './modules/driver/driver.service.js';
import { createVehicleService, type VehicleService } from './modules/vehicles/vehicle.service.js';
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
import { createRouteRegistry, mountRoutes } from './modules/index.js';
import { RedisRateLimiter, type RateLimiter } from './services/rate-limiter.js';
import { NoopMalwareScanner, type MalwareScanner } from './services/malware-scan.js';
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
  // Raw-body routes (Razorpay webhook, F04) must be mounted before express.json().
  app.use(createHelmet());
  app.use(createCors(env.CORS_ALLOWED_ORIGINS));
  app.use(createRateLimiter({ windowMs: env.RATE_LIMIT_WINDOW_MS, limit: env.RATE_LIMIT_MAX }));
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
  const encryptionKey = parseDataKey(env.DATA_ENCRYPTION_KEY);
  const documentService =
    options.documentService ??
    createDocumentService({
      storage,
      scanner: options.malwareScanner ?? new NoopMalwareScanner(),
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
      users: { profile: options.profileService ?? createProfileService(), authenticate },
      driver: { driver: driverService, authenticate },
      vehicles: { vehicles: vehicleService, authenticate },
      adminAuth: {
        service: adminAuthService,
        authenticateAllowingPasswordChange: createAuthenticateAdmin(
          { tokens: adminTokens },
          { allowPasswordChangePending: true },
        ),
        limiter,
        ipLimitPerMinute: env.AUTH_IP_LIMIT_PER_MINUTE,
      },
      driverReview: {
        review: createReviewService({
          storage,
          driver: driverService,
          vehicles: vehicleService,
          encryptionKey,
          signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL,
        }),
        authenticateAdmin: createAuthenticateAdmin({ tokens: adminTokens }),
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
  registerSwagger(app, { enabled: env.SWAGGER_ENABLED });

  // notFound and errorHandler must stay last, in this order.
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
