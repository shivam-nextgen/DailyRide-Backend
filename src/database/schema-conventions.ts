import mongoose, {
  Schema,
  type Model,
  type SchemaDefinition,
  type SchemaOptions,
  type Types,
} from 'mongoose';

/**
 * MongoDB model conventions. Every collection schema is built with `createSchema()`
 * (mutable documents) or `createAppendOnlySchema()` (ledgers and audit logs) so that they all share:
 *
 * - `createdAt` / `updatedAt` as UTC `Date`s (Mongoose timestamps). Append-only schemas have no `updatedAt`.
 * - `schemaVersion`: the document shape version, so data migrations can find old documents.
 * - `strict: 'throw'`: saving a field the schema does not declare is an error, not a silent drop.
 * - Optimistic concurrency on mutable schemas: `save()` of a stale document fails with a VersionError.
 *   Atomic counters and balances still use conditional updates (`updateOne` with a filter), see wallet tasks.
 * - `toJSON` without `__v`, with `_id` exposed as `id`. API responses are still mapped explicitly.
 *
 * Soft delete is opt-in per collection (see plugins/soft-delete.ts). The default is no soft delete:
 * financial and audit collections are append-only and are never deleted.
 */

const COLLECTION_NAME = /^[a-z][A-Za-z0-9]*$/;

export interface ConventionOptions {
  /** Version of this document shape. Bump it together with a data migration. Default 1. */
  schemaVersion?: number;
  /** Collection name in camelCase plural form, for example `walletTransactions`. */
  collection: string;
}

function baseOptions(collection: string): SchemaOptions {
  if (!COLLECTION_NAME.test(collection)) {
    throw new Error(
      `Collection name must be camelCase (for example "walletHolds"): "${collection}"`,
    );
  }
  return {
    collection,
    strict: 'throw',
    strictQuery: true,
    // Indexes come from database/indexes (versioned, applied by "npm run db:indexes"), never from
    // Mongoose, so there is a single source of truth and no surprise builds at startup.
    autoIndex: false,
    minimize: false,
    id: false,
    toJSON: {
      virtuals: false,
      versionKey: false,
      transform: (_doc, ret: Record<string, unknown>) => {
        if (ret['_id'] !== undefined) {
          ret['id'] = (ret['_id'] as Types.ObjectId).toString();
          delete ret['_id'];
        }
        return ret;
      },
    },
  };
}

function withSchemaVersion(definition: SchemaDefinition, version: number): SchemaDefinition {
  return {
    ...definition,
    schemaVersion: { type: Number, required: true, default: version, min: 1 },
  };
}

/** Schema for mutable documents: timestamps, schema version, strict mode, optimistic concurrency. */
export function createSchema(definition: SchemaDefinition, options: ConventionOptions): Schema {
  return new Schema(withSchemaVersion(definition, options.schemaVersion ?? 1), {
    ...baseOptions(options.collection),
    timestamps: true,
    optimisticConcurrency: true,
  });
}

const IMMUTABLE_QUERY_OPERATIONS = [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
] as const;

function immutable(what: string): never {
  throw new Error(`${what} is not allowed: this collection is append-only`);
}

/**
 * Schema for append-only collections such as wallet ledgers and audit logs. Documents can be
 * inserted but never modified or deleted through Mongoose: only `createdAt` exists, and every
 * update, replace, delete, bulkWrite and re-save of an existing document throws.
 *
 * This is an application-level guard. It does not stop code that uses the raw driver
 * (`connection.collection(...)`) or someone with direct database access. Production also
 * restricts the application user's permissions on these collections.
 */
export function createAppendOnlySchema(
  definition: SchemaDefinition,
  options: ConventionOptions,
): Schema {
  const schema = new Schema(withSchemaVersion(definition, options.schemaVersion ?? 1), {
    ...baseOptions(options.collection),
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  });

  schema.pre([...IMMUTABLE_QUERY_OPERATIONS], { document: false, query: true }, function () {
    immutable('Updating or deleting documents');
  });
  schema.pre('save', function () {
    if (!this.isNew) immutable('Re-saving an existing document');
  });
  schema.pre(['updateOne', 'deleteOne'], { document: true, query: false }, function () {
    immutable('Updating or deleting a document');
  });
  schema.pre('bulkWrite', function () {
    immutable('bulkWrite');
  });

  return schema;
}

const LOCKABLE_UPDATES = ['updateOne', 'updateMany', 'findOneAndUpdate'] as const;
const REPLACING_OPERATIONS = ['replaceOne', 'findOneAndReplace'] as const;

function lockedFieldTouched(
  paths: Iterable<string>,
  fields: readonly string[],
): string | undefined {
  for (const path of paths) {
    const hit = fields.find(
      (field) => path === field || path.startsWith(field + '.') || field.startsWith(path + '.'),
    );
    if (hit) return hit;
  }
  return undefined;
}

/** Field paths an update document writes to, across operators such as $set, $unset and $inc. */
function updatedPaths(update: unknown): string[] {
  if (typeof update !== 'object' || update === null) return [];
  const paths: string[] = [];
  for (const [key, value] of Object.entries(update)) {
    if (key === '$setOnInsert') continue; // only applies when inserting a new document
    if (key.startsWith('$')) {
      if (typeof value === 'object' && value !== null) paths.push(...Object.keys(value as object));
    } else {
      paths.push(key);
    }
  }
  return paths;
}

/**
 * Makes fields write-once. Mongoose's `immutable: true` quietly ignores some updates and does not cover
 * dotted paths into a sub-document (`boundary.coordinates`), so on its own it is not a guarantee. This
 * rejects every update, replace and bulk update that touches a locked field, loudly, before it reaches
 * the database. Use it together with `immutable: true` on the same fields.
 *
 * Like the append-only guard, this is an application-level check. Raw driver access bypasses it.
 */
export function lockFields(schema: Schema, fields: readonly string[]): void {
  const reject = (field: string): never => {
    throw new Error(`Field "${field}" is locked and cannot be modified`);
  };

  schema.pre([...LOCKABLE_UPDATES], { document: false, query: true }, function () {
    const update: unknown = this.getUpdate();
    if (Array.isArray(update)) reject(fields.join(', ')); // a pipeline can rewrite any field
    const hit = lockedFieldTouched(updatedPaths(update), fields);
    if (hit) reject(hit);
  });
  schema.pre([...REPLACING_OPERATIONS], { document: false, query: true }, function () {
    reject(fields.join(', ')); // a replacement would overwrite the locked fields
  });
  schema.pre('bulkWrite', function (operations: unknown) {
    for (const operation of Array.isArray(operations)
      ? (operations as Record<string, { update?: unknown }>[])
      : []) {
      if ('replaceOne' in operation) reject(fields.join(', '));
      for (const kind of ['updateOne', 'updateMany'] as const) {
        if (Array.isArray(operation[kind]?.update)) reject(fields.join(', '));
        const hit = lockedFieldTouched(updatedPaths(operation[kind]?.update), fields);
        if (hit) reject(hit);
      }
    }
  });
}

/** Registers a model once per process, so hot reload and repeated imports do not throw OverwriteModelError. */
export function defineModel<TDoc>(name: string, schema: Schema): Model<TDoc> {
  const existing = mongoose.models[name] as Model<TDoc> | undefined;
  return existing ?? mongoose.model<TDoc>(name, schema as unknown as Schema<TDoc>);
}

// ---------------------------------------------------------------------------------------------
// Field helpers
// ---------------------------------------------------------------------------------------------

interface FieldOptions<T> {
  required?: boolean;
  default?: T;
}

/** Money: an integer number of paise, never negative. Floats and unsafe integers are rejected. */
export function paiseField(options: FieldOptions<number> = {}) {
  return {
    type: Number,
    required: options.required ?? true,
    min: 0,
    validate: {
      validator: (value: unknown) => Number.isSafeInteger(value),
      message: '{PATH} must be an integer number of paise',
    },
    ...(options.default === undefined ? {} : { default: options.default }),
  };
}

/** A string restricted to the values of a shared enum from `types/enums.ts`. */
export function enumField<Value extends string>(
  definition: { values: readonly Value[] },
  options: FieldOptions<Value> = {},
) {
  return {
    type: String,
    enum: [...definition.values],
    required: options.required ?? true,
    ...(options.default === undefined ? {} : { default: options.default }),
  };
}

/** Reference to another collection by ObjectId. Referential integrity is enforced by services, not MongoDB. */
export function refField(ref: string, options: { required?: boolean } = {}) {
  return { type: Schema.Types.ObjectId, ref, required: options.required ?? true };
}

/** Strict integer count such as seats or attempts. */
export function countField(options: FieldOptions<number> & { min?: number } = {}) {
  return {
    type: Number,
    required: options.required ?? true,
    min: options.min ?? 0,
    validate: {
      validator: (value: unknown) => Number.isSafeInteger(value),
      message: '{PATH} must be an integer',
    },
    ...(options.default === undefined ? {} : { default: options.default }),
  };
}

/** `[longitude, latitude]` pair with finite values in range. Longitude comes first (GeoJSON order). */
export function isLngLat(value: unknown): value is [number, number] {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [lng, lat] = value as unknown[];
  return (
    typeof lng === 'number' &&
    typeof lat === 'number' &&
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lng >= -180 &&
    lng <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

/**
 * GeoJSON Point sub-document for `2dsphere` indexes. Coordinates are `[longitude, latitude]`.
 * Declare the index on the parent schema, for example `schema.index({ location: '2dsphere' })`.
 */
export const geoPointSchema = new Schema(
  {
    type: { type: String, enum: ['Point'], required: true, default: 'Point' },
    coordinates: {
      type: [Number],
      required: true,
      validate: {
        validator: isLngLat,
        message: 'coordinates must be [longitude, latitude] within valid ranges',
      },
    },
  },
  { _id: false, strict: 'throw' },
);
