import type { Types } from 'mongoose';
import type { UserRepository } from '../interfaces/users.interface.js';
import { UserModel, type UserDocument } from '../models/user.model.js';

/** Creates the Mongoose-backed repository for user account lookups and atomic profile updates. */
export function createUserRepository(): UserRepository {
  return {
    async findByMobile(mobile) {
      return (await UserModel.findOne({ mobile }).lean()) as UserDocument | null;
    },

    async createAccount(doc) {
      const created = await UserModel.create(doc);
      return created.toObject() as unknown as UserDocument;
    },

    async findByIdSummary(userId) {
      return (await UserModel.findById(userId).lean()) as UserDocument | null;
    },

    async findByIdAccount(userId) {
      return (await UserModel.findById(userId)
        .select('role roles status name dob')
        .lean()) as UserDocument | null;
    },

    async findByIdStorageOwner(userId) {
      return (await UserModel.findById(userId).select('mobile name').lean()) as UserDocument | null;
    },

    async findByIdProfileSummary(userId) {
      return (await UserModel.findById(userId).select('name dob').lean()) as UserDocument | null;
    },

    async findByIdLean(userId) {
      return (await UserModel.findById(userId).lean()) as UserDocument | null;
    },

    async findManyByIds(ids) {
      if (ids.length === 0) return [];
      return (await UserModel.find({
        _id: { $in: ids },
      }).lean()) as unknown as UserDocument[];
    },

    async recordLogin(userId, at, session) {
      await UserModel.updateOne(
        { _id: userId },
        { $set: { lastLoginAt: at } },
        session ? { session } : {},
      );
    },

    async searchDriverIds(regex, limit) {
      const docs = (await UserModel.find({
        role: 'driver',
        $or: [{ name: regex }, { mobile: regex }],
      })
        .select('_id')
        .limit(limit)
        .lean()) as unknown as { _id: Types.ObjectId }[];
      return docs.map((doc) => doc._id.toHexString());
    },

    async findActiveById(userId) {
      return (await UserModel.findOne({
        _id: userId,
        status: 'active',
      }).lean()) as UserDocument | null;
    },

    async updateActiveAtomically(userId, set, unset) {
      return (await UserModel.findOneAndUpdate(
        { _id: userId, status: 'active' },
        {
          ...(Object.keys(set).length > 0 ? { $set: set } : {}),
          ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        },
        { returnDocument: 'after' },
      ).lean()) as UserDocument | null;
    },

    async findStatusById(userId) {
      return UserModel.findById(userId).select('status').lean();
    },

    async findAccountForProfileUpdate(userId) {
      return UserModel.findById(userId)
        .select('role roles status mobile name profilePhotoKey')
        .lean();
    },

    async findAccountForRoleEnable(userId) {
      return (await UserModel.findById(userId)
        .select('role roles status name dob profilePhotoKey')
        .lean()) as UserDocument | null;
    },

    async enableAccountRole(userId, nextRoles) {
      return (await UserModel.findOneAndUpdate(
        { _id: userId, status: 'active' },
        { $set: { roles: nextRoles } },
        { returnDocument: 'after' },
      ).lean()) as UserDocument | null;
    },
  };
}
