import { type Types } from 'mongoose';
import { runInTransaction } from '@/database/index.js';
import type { AuthRepository, SessionRepository } from '../interfaces/auth.interface.js';
import { OtpVerificationModel } from '../models/auth.model.js';
import {
  RefreshTokenModel,
  UserDeviceModel,
  type RefreshTokenDocument,
} from '../models/session.model.js';

/** Creates the Mongoose-backed repository for login OTP persistence and atomic attempt counters. */
export function createAuthRepository(): AuthRepository {
  return {
    async findLatestCreatedAt(key) {
      return OtpVerificationModel.findOne(key).sort({ createdAt: -1 }).select('createdAt').lean();
    },

    async replaceActiveOtpTransactionally({
      key,
      recordId,
      otpHash,
      expiresAt,
      now,
      assertCooldownCleared,
    }) {
      await runInTransaction(async (session) => {
        const latest = (await OtpVerificationModel.findOne(key)
          .sort({ createdAt: -1 })
          .select('createdAt')
          .session(session)
          .lean()) as { createdAt: Date } | null;
        assertCooldownCleared(latest?.createdAt);

        await OtpVerificationModel.updateMany(
          { ...key, isUsed: false },
          { $set: { isUsed: true, usedAt: now } },
          { session },
        );
        await OtpVerificationModel.create(
          [
            {
              _id: recordId,
              ...key,
              otpHash,
              expiresAt,
              attempts: 0,
              isUsed: false,
              createdAt: now,
            },
          ],
          { session },
        );
      });
    },

    async deleteOtpById(recordId) {
      await OtpVerificationModel.deleteOne({ _id: recordId });
    },

    async findLiveOtpWithHash(key) {
      return OtpVerificationModel.findOne({ ...key, isUsed: false })
        .select('+otpHash')
        .lean();
    },

    async markOtpUsed(recordId, usedAt) {
      const res = await OtpVerificationModel.updateOne(
        { _id: recordId, isUsed: false },
        { $set: { isUsed: true, usedAt } },
      );
      return res.modifiedCount;
    },

    async incrementAttemptIfLive({ recordId, now, maxAttempts }) {
      return OtpVerificationModel.findOneAndUpdate(
        { _id: recordId, isUsed: false, expiresAt: { $gt: now }, attempts: { $lt: maxAttempts } },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' },
      )
        .select('+otpHash')
        .lean();
    },
  };
}

/** Creates the Mongoose-backed repository for refresh token families and registered user devices. */
export function createSessionRepository(): SessionRepository {
  return {
    async runInTransaction(work) {
      return runInTransaction(work);
    },

    async revokeActive(filter, reason, now, retainUntil, session) {
      const active = (await RefreshTokenModel.find({ ...filter, revokedAt: null })
        .select('familyId')
        .limit(500)
        .session(session ?? null)
        .lean()) as unknown as { familyId: Types.ObjectId }[];
      if (active.length === 0) return [];
      await RefreshTokenModel.updateMany(
        { ...filter, revokedAt: null },
        {
          $set: { revokedAt: now, revokedReason: reason },
          $min: { expiresAt: retainUntil },
        },
        session ? { session } : {},
      );
      return [...new Set(active.map((doc) => doc.familyId.toHexString()))];
    },

    async upsertDevice(userId, device, now, session) {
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
    },

    async clearStaleFcmToken(fcmToken, ownerUserId, session) {
      await UserDeviceModel.updateMany(
        { fcmToken, userId: { $ne: ownerUserId } },
        { $unset: { fcmToken: 1 } },
        { session },
      );
    },

    async createRefreshToken(doc, session) {
      await RefreshTokenModel.create([doc], { session });
    },

    async rotateActiveRefreshToken({ tokenHash, now, retainUntil, nextTokenHash, nextExpiresAt }) {
      return runInTransaction(async (session) => {
        const used = (await RefreshTokenModel.findOneAndUpdate(
          { tokenHash, revokedAt: null, expiresAt: { $gt: now } },
          {
            $set: { revokedAt: now, revokedReason: 'rotated' },
            $min: { expiresAt: retainUntil },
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
              tokenHash: nextTokenHash,
              expiresAt: nextExpiresAt,
            },
          ],
          { session },
        );
        return used;
      });
    },

    async findRefreshTokenByHash(tokenHash) {
      return (await RefreshTokenModel.findOne({
        tokenHash,
      }).lean()) as unknown as RefreshTokenDocument | null;
    },
  };
}
