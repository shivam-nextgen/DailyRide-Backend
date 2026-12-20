import { Types, type ClientSession } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { UserRole } from '../../types/enums.js';
import { addSeconds, systemClock, type Clock } from '../../utils/date.js';
import { getUserSummary, recordLogin } from '../users/user.service.js';
import type { AccessTokenService } from './access-token.js';
import { generateRefreshToken, hashRefreshToken } from './refresh-token.js';
import type { SessionRevocations } from './session-revocations.js';
import {
  RefreshTokenModel,
  UserDeviceModel,
  type RefreshRevocationReason,
  type RefreshTokenDocument,
} from './session.model.js';

/**
 * Sessions: one per sign-in on a device.
 *
 * - Sign-in creates a refresh-token chain (a "family") and records the device. A new sign-in on the same
 *   device ends the device's earlier session.
 * - Refreshing exchanges a refresh token for a new access token and a new refresh token. The old refresh token
 *   is revoked in the same transaction, using a conditional update, so of two parallel requests with the same
 *   token at most one succeeds.
 * - A refresh token that was already used (rotated) and is presented again means a copy exists somewhere it
 *   should not. The whole session is revoked and the user has to sign in again.
 * - Ending a session (logout, replay, blocked account) revokes its refresh tokens in MongoDB and records the
 *   session in the revocation store so that its access token stops working at once, not 15 minutes later.
 */
const DEFAULT_ROTATED_RETENTION_SECONDS = 7 * 24 * 3600;
/** The revocation store entry must outlive any access token of the session. */
const REVOCATION_MARGIN_SECONDS = 60;

export interface DeviceInfo {
  deviceId: string;
  fcmToken?: string | undefined;
  platform?: 'android' | 'ios' | undefined;
  appVersion?: string | undefined;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  refreshExpiresInSeconds: number;
}

export interface SessionIdentity {
  userId: string;
  role: UserRole;
}

export interface SessionConfig {
  refreshTtlSeconds: number;
  /** Lifetime of the access tokens, to size the revocation entries. */
  accessTtlSeconds: number;
  /** Key for the refresh token hash (JWT_REFRESH_SECRET). */
  refreshHashSecret: string;
  /** How long a used refresh token stays in the database so a replay can still be recognised. */
  rotatedRetentionSeconds?: number;
}

export interface SessionDependencies {
  accessTokens: AccessTokenService;
  revocations: SessionRevocations;
  config: SessionConfig;
  clock?: Clock;
}

export interface SessionService {
  start(identity: SessionIdentity, device: DeviceInfo): Promise<SessionTokens>;
  refresh(refreshToken: string): Promise<SessionTokens>;
  /** Ends one session. Idempotent. */
  revokeSession(userId: string, sessionId: string, reason: RefreshRevocationReason): Promise<void>;
  /** Ends every session of a user, for example when the account is blocked. Idempotent. */
  revokeAllForUser(userId: string, reason: RefreshRevocationReason): Promise<void>;
}

const refreshRejected = (): AppError =>
  new AppError('UNAUTHORIZED', 'The session has ended. Sign in again.');

export function createSessionService(deps: SessionDependencies): SessionService {
  const { accessTokens, revocations, config } = deps;
  const clock = deps.clock ?? systemClock;
  const retention = config.rotatedRetentionSeconds ?? DEFAULT_ROTATED_RETENTION_SECONDS;

  /** Marks sessions as ended for access-token checks. Never throws: MongoDB is already the source of truth. */
  async function markRevoked(sessionIds: readonly string[]): Promise<void> {
    try {
      await revocations.revoke(sessionIds, config.accessTtlSeconds + REVOCATION_MARGIN_SECONDS);
    } catch (error) {
      // The refresh tokens are revoked, so the session cannot be extended. Its access token (at most
      // JWT_ACCESS_TTL) may still work until it expires.
      getLogger().error({ err: error, sessionIds }, 'Could not record revoked sessions');
    }
  }

  async function issue(
    identity: SessionIdentity,
    familyId: Types.ObjectId,
    refreshToken: string,
  ): Promise<SessionTokens> {
    const access = await accessTokens.sign({ ...identity, sessionId: familyId.toHexString() });
    return {
      accessToken: access.token,
      refreshToken,
      tokenType: 'Bearer',
      expiresInSeconds: access.expiresInSeconds,
      refreshExpiresInSeconds: config.refreshTtlSeconds,
    };
  }

  /** Revokes the still-active tokens that match, and returns the sessions they belonged to. */
  async function revokeActive(
    filter: Record<string, unknown>,
    reason: RefreshRevocationReason,
    now: Date,
    session?: ClientSession,
  ): Promise<string[]> {
    const active = (await RefreshTokenModel.find({ ...filter, revokedAt: null })
      .select('familyId')
      .session(session ?? null)
      .lean()) as unknown as { familyId: Types.ObjectId }[];
    if (active.length === 0) return [];
    await RefreshTokenModel.updateMany(
      { ...filter, revokedAt: null },
      {
        $set: { revokedAt: now, revokedReason: reason },
        $min: { expiresAt: addSeconds(now, retention) },
      },
      session ? { session } : {},
    );
    return [...new Set(active.map((doc) => doc.familyId.toHexString()))];
  }

  return {
    async start(identity, device) {
      const now = clock.now();
      const userId = new Types.ObjectId(identity.userId);
      const familyId = new Types.ObjectId();
      const refreshToken = generateRefreshToken();

      const superseded = await inTransaction(async (session) => {
        await UserDeviceModel.updateOne(
          { userId, deviceId: device.deviceId },
          {
            $set: {
              lastActiveAt: now,
              ...(device.fcmToken === undefined ? {} : { fcmToken: device.fcmToken }),
              ...(device.platform === undefined ? {} : { platform: device.platform }),
              ...(device.appVersion === undefined ? {} : { appVersion: device.appVersion }),
            },
          },
          { upsert: true, session },
        );
        if (device.fcmToken !== undefined) {
          // A push token belongs to one user. If someone else signed in on this phone before, stop sending
          // them this user's notifications.
          await UserDeviceModel.updateMany(
            { fcmToken: device.fcmToken, userId: { $ne: userId } },
            { $unset: { fcmToken: 1 } },
            { session },
          );
        }
        const ended = await revokeActive(
          { userId, deviceId: device.deviceId },
          'superseded',
          now,
          session,
        );
        await RefreshTokenModel.create(
          [
            {
              userId,
              familyId,
              tokenHash: hashRefreshToken(config.refreshHashSecret, refreshToken),
              deviceId: device.deviceId,
              expiresAt: addSeconds(now, config.refreshTtlSeconds),
            },
          ],
          { session },
        );
        await recordLogin(userId, now, session);
        return ended;
      });

      await markRevoked(superseded);
      return issue(identity, familyId, refreshToken);
    },

    async refresh(presented) {
      const now = clock.now();
      const tokenHash = hashRefreshToken(config.refreshHashSecret, presented);
      const nextToken = generateRefreshToken();

      // Use the token up and issue its successor together. The conditional update lets exactly one request win.
      const rotated = await inTransaction(async (session) => {
        const used = (await RefreshTokenModel.findOneAndUpdate(
          { tokenHash, revokedAt: null, expiresAt: { $gt: now } },
          {
            $set: { revokedAt: now, revokedReason: 'rotated' },
            $min: { expiresAt: addSeconds(now, retention) },
          },
          { session, returnDocument: 'after' },
        ).lean()) as unknown as RefreshTokenDocument | null;
        if (!used) return null;
        await RefreshTokenModel.create(
          [
            {
              userId: used.userId,
              familyId: used.familyId,
              deviceId: used.deviceId,
              tokenHash: hashRefreshToken(config.refreshHashSecret, nextToken),
              expiresAt: addSeconds(now, config.refreshTtlSeconds),
            },
          ],
          { session },
        );
        return used;
      });

      if (!rotated) {
        // Why did it fail? A token that was already used means a replay. Anything else is just not valid.
        const known = (await RefreshTokenModel.findOne({
          tokenHash,
        }).lean()) as unknown as RefreshTokenDocument | null;
        if (known?.revokedReason === 'rotated') {
          getLogger().warn(
            { userId: known.userId.toHexString(), sessionId: known.familyId.toHexString() },
            'Refresh token reuse detected, session revoked',
          );
          const ended = await revokeActive(
            { userId: known.userId, familyId: known.familyId, deviceId: known.deviceId },
            'replay',
            now,
          );
          await markRevoked([known.familyId.toHexString(), ...ended]);
        }
        throw refreshRejected();
      }

      const user = await getUserSummary(rotated.userId.toHexString());
      if (user?.status !== 'active') {
        const ended = await revokeActive(
          { userId: rotated.userId, familyId: rotated.familyId },
          'account_inactive',
          now,
        );
        await markRevoked([rotated.familyId.toHexString(), ...ended]);
        throw refreshRejected();
      }

      return issue({ userId: user.id, role: user.role }, rotated.familyId, nextToken);
    },

    async revokeSession(userId, sessionId, reason) {
      const ended = await revokeActive(
        { userId: new Types.ObjectId(userId), familyId: new Types.ObjectId(sessionId) },
        reason,
        clock.now(),
      );
      await markRevoked([sessionId, ...ended]);
    },

    async revokeAllForUser(userId, reason) {
      const ended = await revokeActive({ userId: new Types.ObjectId(userId) }, reason, clock.now());
      await markRevoked(ended);
    },
  };
}
