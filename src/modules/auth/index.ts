export {
  OTP_LENGTH,
  generateOtp,
  hashOtp,
  otpMatches,
  type OtpBinding,
} from './helpers/otp.helper.js';
export {
  REFRESH_TOKEN_PATTERN,
  generateRefreshToken,
  hashRefreshToken,
} from './helpers/refresh-token.helper.js';
export type {
  AccessTokenClaims,
  AccessTokenConfig,
  AccessTokenService,
  AuthConfig,
  AuthDependencies,
  AuthRepository,
  AuthRouterDependencies,
  AuthService,
  DeviceInfo,
  LoginResult,
  LoginService,
  OtpRequestResult,
  SessionConfig,
  SessionDependencies,
  SessionIdentity,
  SessionRepository,
  SessionRevocations,
  SessionService,
  SessionTokens,
  VerifiedOtpResult,
} from './interfaces/auth.interface.js';
export {
  OtpVerificationModel,
  type OtpVerification,
  type OtpVerificationRecord,
} from './models/auth.model.js';
export {
  RefreshTokenModel,
  UserDeviceModel,
  type RefreshRevocationReason,
  type RefreshToken,
  type RefreshTokenDocument,
  type UserDevice,
} from './models/session.model.js';
export { createAuthRepository, createSessionRepository } from './repositories/auth.repository.js';
export { createAuthRouter, inertAuthDependencies } from './routes/auth.routes.js';
export {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  createAccessTokenService,
} from './services/access-token.service.js';
export { createAuthService } from './services/auth.service.js';
export { createLoginService } from './services/login.service.js';
export {
  InMemorySessionRevocations,
  RedisSessionRevocations,
} from './services/session-revocations.service.js';
export { createSessionService } from './services/session.service.js';
export {
  mobileSchema,
  refreshTokenBodySchema,
  sendOtpBodySchema,
  verifyOtpBodySchema,
  type RefreshTokenBody,
  type SendOtpBody,
  type VerifyOtpBody,
} from './validations/auth.validation.js';
