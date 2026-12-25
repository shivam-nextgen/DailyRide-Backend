import type { AdminPrincipal } from '@/types/auth.js';

/** Admin login response payload. */
export interface AdminLoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  /** True until the admin replaces the password they were given. Until then only the password change works. */
  mustChangePassword: boolean;
  admin: { id: string; name: string; email: string };
}

/** Public admin authentication and password-change service contract. */
export interface AdminAuthService {
  /** Authenticates an admin email/password and issues an admin access JWT. */
  login(input: {
    email: string;
    password: string;
    ip?: string | undefined;
  }): Promise<AdminLoginResult>;
  /** Changes an admin's password and bumps `tokenVersion` to invalidate prior tokens. */
  changePassword(input: {
    adminId: string;
    currentPassword: string;
    newPassword: string;
    ip?: string | undefined;
  }): Promise<{ accessToken: string; tokenType: 'Bearer'; expiresInSeconds: number }>;
}

/** Admin JWT signing and verification contract. */
export interface AdminTokenService {
  /** Signs an HS256 admin JWT bound to `adminId` and `tokenVersion`. */
  sign(
    adminId: string,
    tokenVersion?: number,
  ): Promise<{ token: string; expiresInSeconds: number }>;
  /** Verifies an admin token or throws `401 UNAUTHORIZED`. */
  verify(
    token: string,
  ): Promise<{ adminId: string; issuedAtSeconds: number; tokenVersion: number }>;
}

/** Fresh admin principal and token-validity metadata loaded on each authenticated admin request. */
export interface AdminAccess {
  principal: AdminPrincipal;
  /** True until the admin has replaced the password they were given. */
  mustChangePassword: boolean;
  passwordChangedAt: Date | undefined;
  tokenVersion: number;
}

/** Input accepted by `bootstrapFirstAdmin`. */
export interface BootstrapInput {
  name: string;
  email: string;
  password: string;
}

/** Result returned by `bootstrapFirstAdmin`. */
export interface BootstrapResult {
  /** False when a super admin already exists. Nothing was changed in that case. */
  created: boolean;
  adminId: string;
}
