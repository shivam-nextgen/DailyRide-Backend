import { Schema, type Types } from 'mongoose';
import { createSchema, defineModel, lockFields, refField } from '@/database/index.js';

/** Reason recorded when a refresh token is revoked or rotated. */
export type RefreshRevocationReason =
  'rotated' | 'replay' | 'logout' | 'superseded' | 'account_inactive' | 'revoked_all';

/** Stored refresh-token link belonging to a per-sign-in token family. */
export interface RefreshToken {
  userId: Types.ObjectId;
  /** Session ID shared across every rotated token in this login chain. */
  familyId: Types.ObjectId;
  /** HMAC-SHA256 hex digest of the opaque refresh token. */
  tokenHash: string;
  deviceId: string;
  expiresAt: Date;
  revokedAt?: Date | undefined;
  revokedReason?: RefreshRevocationReason | undefined;
}

/** Hydrated lean or Mongoose document shape for `RefreshToken`. */
export type RefreshTokenDocument = RefreshToken & {
  _id: Types.ObjectId;
  createdAt: Date;
};

const REASONS: RefreshRevocationReason[] = [
  'rotated',
  'replay',
  'logout',
  'superseded',
  'account_inactive',
  'revoked_all',
];

const refreshTokenSchema = createSchema(
  {
    userId: refField('users'),
    familyId: { type: Schema.Types.ObjectId, required: true },
    tokenHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
    deviceId: { type: String, required: true, minlength: 8, maxlength: 128 },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    revokedReason: { type: String, enum: REASONS },
  },
  { collection: 'refreshTokens' },
);

lockFields(refreshTokenSchema, ['userId', 'familyId', 'tokenHash', 'deviceId']);

/** Mongoose model for opaque refresh-token families (`refreshTokens`). */
export const RefreshTokenModel = defineModel<RefreshToken>('RefreshToken', refreshTokenSchema);

/** Registered mobile device and optional FCM push token associated with a user. */
export interface UserDevice {
  userId: Types.ObjectId;
  deviceId: string;
  /** Firebase Cloud Messaging token (optional if notifications were declined). */
  fcmToken?: string | undefined;
  platform?: 'android' | 'ios' | undefined;
  appVersion?: string | undefined;
  lastActiveAt: Date;
}

const userDeviceSchema = createSchema(
  {
    userId: refField('users'),
    deviceId: { type: String, required: true, minlength: 8, maxlength: 128 },
    fcmToken: { type: String, minlength: 1, maxlength: 4096 },
    platform: { type: String, enum: ['android', 'ios'] },
    appVersion: { type: String, maxlength: 32 },
    lastActiveAt: { type: Date, required: true },
  },
  { collection: 'userDevices' },
);

lockFields(userDeviceSchema, ['userId', 'deviceId']);

/** Mongoose model for signed-in user devices (`userDevices`). */
export const UserDeviceModel = defineModel<UserDevice>('UserDevice', userDeviceSchema);
