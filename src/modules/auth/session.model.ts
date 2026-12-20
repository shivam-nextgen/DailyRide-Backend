import type { Types } from 'mongoose';
import { Schema } from 'mongoose';
import {
  createSchema,
  defineModel,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';

/**
 * One refresh token. Tokens form a chain per sign-in: the family id (the "session id" inside access tokens)
 * stays the same while each refresh replaces the token with a new one. Only a keyed hash is stored.
 *
 * A token is used once. Using it revokes it (`rotated`), and presenting an already-rotated token again is
 * treated as theft: the whole family is revoked (`replay`). Revoked documents are kept for a limited time so
 * a replay can still be recognised, then removed by the TTL index on `expiresAt`.
 */
export type RefreshRevocationReason =
  'rotated' | 'replay' | 'logout' | 'superseded' | 'account_inactive' | 'revoked_all';

export interface RefreshToken {
  userId: Types.ObjectId;
  /** The session this token belongs to. Same for every token in the chain. */
  familyId: Types.ObjectId;
  /** HMAC-SHA256 of the token, hex. */
  tokenHash: string;
  deviceId: string;
  expiresAt: Date;
  revokedAt?: Date | undefined;
  revokedReason?: RefreshRevocationReason | undefined;
}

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

// Whose token it is and what it is never change. expiresAt may be shortened when a token is revoked.
lockFields(refreshTokenSchema, ['userId', 'familyId', 'tokenHash', 'deviceId']);

export const RefreshTokenModel = defineModel<RefreshToken>('RefreshToken', refreshTokenSchema);

/** A phone or tablet a user signed in from, and where to send it push notifications. */
export interface UserDevice {
  userId: Types.ObjectId;
  deviceId: string;
  /** Firebase Cloud Messaging token. Optional: the user may have refused notifications. */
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

export const UserDeviceModel = defineModel<UserDevice>('UserDevice', userDeviceSchema);
