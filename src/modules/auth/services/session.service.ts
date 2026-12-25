import { Types } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { AppError } from '@/errors/app-error.js';
import { getUserSummary, recordLogin } from '@/modules/users/index.js';
import { addSeconds, systemClock } from '@/utils/date.js';
import { generateRefreshToken, hashRefreshToken } from '../helpers/refresh-token.helper.js';
import type {
  SessionDependencies,
  SessionIdentity,
  SessionService,
  SessionTokens,
} from '../interfaces/auth.interface.js';
import type { RefreshRevocationReason } from '../models/session.model.js';
import { createSessionRepository } from '../repositories/auth.repository.js';

const DEFAULT_ROTATED_RETENTION_SECONDS = 7 * 24 * 3600;
const REVOCATION_MARGIN_SECONDS = 60;

const refreshRejected = (): AppError =>
  new AppError('UNAUTHORIZED', 'The session has ended. Sign in again.');

/**
 * Creates the per-device session service managing opaque refresh-token rotation chains, replay
 * detection, and immediate session revocation via Redis/in-memory stores.
 */
export function createSessionService(deps: SessionDependencies): SessionService {
  const { accessTokens, revocations, config } = deps;
  const repository = deps.repository ?? createSessionRepository();
  const clock = deps.clock ?? systemClock;
  const retention = config.rotatedRetentionSeconds ?? DEFAULT_ROTATED_RETENTION_SECONDS;

  async function markRevoked(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    try {
      await revocations.revoke(sessionIds, config.accessTtlSeconds + REVOCATION_MARGIN_SECONDS);
    } catch (error) {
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

  async function revokeFamily(
    filter: Record<string, unknown>,
    reason: RefreshRevocationReason,
    now: Date,
  ): Promise<string[]> {
    return repository.revokeActive(filter, reason, now, addSeconds(now, retention));
  }

  return {
    async start(identity, device) {
      const now = clock.now();
      const userId = new Types.ObjectId(identity.userId);
      const familyId = new Types.ObjectId();
      const refreshToken = generateRefreshToken();

      const superseded = await repository.runInTransaction(async (session) => {
        await repository.upsertDevice(userId, device, now, session);
        if (device.fcmToken !== undefined) {
          await repository.clearStaleFcmToken(device.fcmToken, userId, session);
        }
        const ended = await repository.revokeActive(
          { userId, deviceId: device.deviceId },
          'superseded',
          now,
          addSeconds(now, retention),
          session,
        );
        await repository.createRefreshToken(
          {
            userId,
            familyId,
            tokenHash: hashRefreshToken(config.refreshHashSecret, refreshToken),
            deviceId: device.deviceId,
            expiresAt: addSeconds(now, config.refreshTtlSeconds),
          },
          session,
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

      const rotated = await repository.rotateActiveRefreshToken({
        tokenHash,
        now,
        retainUntil: addSeconds(now, retention),
        nextTokenHash: hashRefreshToken(config.refreshHashSecret, nextToken),
        nextExpiresAt: addSeconds(now, config.refreshTtlSeconds),
      });

      if (!rotated) {
        const known = await repository.findRefreshTokenByHash(tokenHash);
        if (known?.revokedReason === 'rotated') {
          getLogger().warn(
            { userId: known.userId.toHexString(), sessionId: known.familyId.toHexString() },
            'Refresh token reuse detected, session revoked',
          );
          const ended = await revokeFamily(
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
        const ended = await revokeFamily(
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
      const ended = await revokeFamily(
        { userId: new Types.ObjectId(userId), familyId: new Types.ObjectId(sessionId) },
        reason,
        clock.now(),
      );
      await markRevoked([sessionId, ...ended]);
    },

    async revokeAllForUser(userId, reason) {
      const ended = await revokeFamily({ userId: new Types.ObjectId(userId) }, reason, clock.now());
      await markRevoked(ended);
    },
  };
}
