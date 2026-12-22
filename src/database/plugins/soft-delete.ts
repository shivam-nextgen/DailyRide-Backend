import type { ClientSession, Model, Schema } from 'mongoose';

/**
 * Opt-in soft delete. Policy: use it ONLY for collections where the product needs a record to
 * outlive a user's deletion request, which today means `users` (account deletion, DPDP retention).
 * Everything else either keeps its data (rides, bookings), is append-only (ledgers, audit logs),
 * or is cleaned up by TTL (OTPs, sessions). Do not add it by default.
 *
 * A soft-deleted document stays in the collection with `deletedAt` set. Unique indexes still
 * apply to it, so a deleted user's mobile number stays reserved until the retention job anonymises it.
 * Queries are not filtered automatically (hidden filters surprise admin and audit code);
 * spread `NOT_DELETED` into the filter where deleted documents must be excluded.
 */
export interface SoftDeletable {
  deletedAt?: Date | null;
}

/** Filter fragment that excludes soft-deleted documents: `Model.find({ ...NOT_DELETED, status: 'active' })`. */
export const NOT_DELETED = Object.freeze({ deletedAt: null });

export interface SoftDeleteStatics {
  /**
   * Marks the first document matching `filter` as deleted. Returns true if a document was deleted
   * by this call, false if none matched or it was already deleted (so repeating the call is safe).
   */
  softDelete(
    filter: Record<string, unknown>,
    options?: { session?: ClientSession; at?: Date },
  ): Promise<boolean>;
}

export function softDeletePlugin(schema: Schema): void {
  schema.add({ deletedAt: { type: Date, default: null } });

  schema.statics['softDelete'] = async function softDelete(
    this: Model<SoftDeletable>,
    filter: Record<string, unknown>,
    options: { session?: ClientSession; at?: Date } = {},
  ): Promise<boolean> {
    const result = await this.updateOne(
      { ...filter, ...NOT_DELETED },
      { $set: { deletedAt: options.at ?? new Date() } },
      options.session ? { session: options.session } : {},
    );
    return result.modifiedCount === 1;
  };
}
