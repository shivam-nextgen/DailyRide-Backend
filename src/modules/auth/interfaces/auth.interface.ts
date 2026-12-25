import type { RequestHandler } from 'express';
import type { ClientSession, Types } from 'mongoose';
import type { UserSummary } from '@/modules/users/index.js';
import type { RateLimiter } from '@/services/rate-limiter.js';
import type { SmsProvider } from '@/services/sms/sms-provider.js';
import type { UserRole } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { OtpVerificationRecord } from '../models/auth.model.js';
import type { RefreshRevocationReason, RefreshTokenDocument } from '../models/session.model.js';

/** Claims encoded into short-lived user access JWTs. */
export interface AccessTokenClaims {
  userId: string;
  role: UserRole;
  sessionId: string;
}

/** Configuration for signing and verifying HS256 user access tokens. */
export interface AccessTokenConfig {
  secret: string;
  ttlSeconds: number;
  clock?: Clock;
}

/** Service that signs and verifies passenger/driver access JWTs. */
export interface AccessTokenService {
  sign(claims: AccessTokenClaims): Promise<{ token: string; expiresInSeconds: number }>;
  /** Throws `AppError('UNAUTHORIZED')` for anything that is not a valid, unexpired user token. */
  verify(token: string): Promise<AccessTokenClaims>;
}

/** Store tracking prematurely ended session IDs so revoked access tokens fail immediately. */
export interface SessionRevocations {
  revoke(sessionIds: readonly string[], ttlSeconds: number): Promise<void>;
  isRevoked(sessionId: string): Promise<boolean>;
}

/** Rate-limit, TTL, and hashing configuration for OTP login flows. */
export interface AuthConfig {
  otpTtlMinutes: number;
  maxAttempts: number;
  resendSeconds: number;
  sendLimitPerHour: number;
  hashSecret: string;
}

/** Dependencies accepted by `createAuthService`. */
export interface AuthDependencies {
  sms: SmsProvider;
  limiter: RateLimiter;
  config: AuthConfig;
  repository?: AuthRepository;
  clock?: Clock;
}

/** Public response payload returned when a login OTP is issued. */
export interface OtpRequestResult {
  expiresInSeconds: number;
  resendAfterSeconds: number;
  /** Temporary OTP returned in API response while Evolution API WhatsApp delivery is bypassed. */
  otp?: string | undefined;
}

/** Verified mobile/role pair returned after consuming a valid login OTP. */
export interface VerifiedOtpResult {
  mobile: string;
  appRole: UserRole;
}

/** Mongoose persistence contract for OTP verification records. */
export interface AuthRepository {
  findLatestCreatedAt(key: {
    mobile: string;
    purpose: 'login';
    appRole: UserRole;
  }): Promise<{ createdAt: Date } | null>;
  replaceActiveOtpTransactionally(input: {
    key: { mobile: string; purpose: 'login'; appRole: UserRole };
    recordId: Types.ObjectId;
    otpHash: string;
    expiresAt: Date;
    now: Date;
    assertCooldownCleared: (lastCreatedAt: Date | undefined) => void;
  }): Promise<void>;
  deleteOtpById(recordId: Types.ObjectId): Promise<void>;
  findLiveOtpWithHash(key: {
    mobile: string;
    purpose: 'login';
    appRole: UserRole;
  }): Promise<(OtpVerificationRecord & { _id: Types.ObjectId }) | null>;
  markOtpUsed(recordId: Types.ObjectId, usedAt: Date): Promise<number>;
  incrementAttemptIfLive(input: {
    recordId: Types.ObjectId;
    now: Date;
    maxAttempts: number;
  }): Promise<(OtpVerificationRecord & { _id: Types.ObjectId }) | null>;
}

/** Service issuing and verifying single-use mobile login OTPs. */
export interface AuthService {
  requestOtp(input: { mobile: string; appRole: UserRole }): Promise<OtpRequestResult>;
  verifyOtp(input: { mobile: string; appRole: UserRole; otp: string }): Promise<VerifiedOtpResult>;
}

/** Client device metadata registered alongside a refresh-token session family. */
export interface DeviceInfo {
  deviceId: string;
  fcmToken?: string | undefined;
  platform?: 'android' | 'ios' | undefined;
  appVersion?: string | undefined;
}

/** Pair of short-lived access JWT and opaque refresh token returned on login or refresh. */
export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  refreshExpiresInSeconds: number;
}

/** User identity claims bound to a session. */
export interface SessionIdentity {
  userId: string;
  role: UserRole;
}

/** TTL and secret configuration for refresh-token session chains. */
export interface SessionConfig {
  refreshTtlSeconds: number;
  /** Lifetime of access tokens, used to size entries in the revocation store. */
  accessTtlSeconds: number;
  /** Key for the refresh token hash (`JWT_REFRESH_SECRET`). */
  refreshHashSecret: string;
  /** How long a rotated refresh token stays in MongoDB so replays can be detected. */
  rotatedRetentionSeconds?: number;
}

/** Persistence contract for refresh token families and user device push tokens. */
export interface SessionRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  revokeActive(
    filter: Record<string, unknown>,
    reason: RefreshRevocationReason,
    now: Date,
    retainUntil: Date,
    session?: ClientSession,
  ): Promise<string[]>;
  upsertDevice(
    userId: Types.ObjectId,
    device: DeviceInfo,
    now: Date,
    session: ClientSession,
  ): Promise<void>;
  clearStaleFcmToken(
    fcmToken: string,
    ownerUserId: Types.ObjectId,
    session: ClientSession,
  ): Promise<void>;
  createRefreshToken(
    doc: {
      userId: Types.ObjectId;
      familyId: Types.ObjectId;
      tokenHash: string;
      deviceId: string;
      expiresAt: Date;
    },
    session: ClientSession,
  ): Promise<void>;
  rotateActiveRefreshToken(input: {
    tokenHash: string;
    now: Date;
    retainUntil: Date;
    nextTokenHash: string;
    nextExpiresAt: Date;
  }): Promise<RefreshTokenDocument | null>;
  findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenDocument | null>;
}

/** Dependencies accepted by `createSessionService`. */
export interface SessionDependencies {
  accessTokens: AccessTokenService;
  revocations: SessionRevocations;
  config: SessionConfig;
  repository?: SessionRepository;
  clock?: Clock;
}

/** Service managing per-device refresh-token chains, rotation, replay revocation, and logout. */
export interface SessionService {
  start(identity: SessionIdentity, device: DeviceInfo): Promise<SessionTokens>;
  refresh(refreshToken: string): Promise<SessionTokens>;
  /** Ends one session. Idempotent. */
  revokeSession(userId: string, sessionId: string, reason: RefreshRevocationReason): Promise<void>;
  /** Ends every session of a user, for example when the account is blocked. Idempotent. */
  revokeAllForUser(userId: string, reason: RefreshRevocationReason): Promise<void>;
}

/** Result returned on successful OTP sign-in. */
export interface LoginResult {
  tokens: SessionTokens;
  user: UserSummary;
  /** True when this sign-in created the account. */
  isNewUser: boolean;
  /** False until the person has filled in their profile name. */
  profileComplete: boolean;
}

/** High-level sign-in, token refresh, and sign-out orchestration service. */
export interface LoginService {
  login(input: {
    mobile: string;
    otp: string;
    appRole: UserRole;
    device: DeviceInfo;
  }): Promise<LoginResult>;
  refresh(refreshToken: string): Promise<SessionTokens>;
  logout(input: { userId: string; sessionId: string }): Promise<void>;
}

/** Dependencies accepted by `createAuthRouter` and `createAuthController`. */
export interface AuthRouterDependencies {
  /** One-time codes. */
  service: AuthService;
  /** Sign-in, refresh and sign-out. */
  login: LoginService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
  limiter: RateLimiter;
  /** Requests per minute per IP, separately for sending and verifying codes. */
  ipLimitPerMinute: number;
  /** Requests per minute per IP for refreshing tokens. */
  refreshIpLimitPerMinute: number;
}
