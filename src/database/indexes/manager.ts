import type { mongo } from 'mongoose';
import { INDEX_MIGRATIONS, type IndexDefinition, type IndexMigration } from './definitions.js';

/** Collection that records which index migrations have been applied (one document per version). */
export const INDEX_LEDGER_COLLECTION = 'indexMigrations';

const ID_NOT_FOUND_CODES = new Set([26, 27]); // NamespaceNotFound, IndexNotFound

type Db = mongo.Db;

const keyId = (collection: string, name: string): string => `${collection}.${name}`;

/**
 * Checks a migration list for mistakes before it touches a database: versions must be positive
 * integers in strictly increasing order, names must be unique per collection, and a migration may
 * only drop an index that an earlier migration created. Returns problems; empty means valid.
 */
export function validateMigrations(migrations: readonly IndexMigration[]): string[] {
  const problems: string[] = [];
  const live = new Set<string>();
  let previous = 0;

  for (const migration of migrations) {
    const where = `v${String(migration.version)}`;
    if (!Number.isInteger(migration.version) || migration.version <= previous) {
      problems.push(`${where}: versions must be positive integers in strictly increasing order`);
    }
    previous = migration.version;

    // Drops run first, so one migration can replace an index (drop the old one, create the new one).
    for (const dropped of migration.drop ?? []) {
      const id = keyId(dropped.collection, dropped.name);
      if (!live.has(id)) {
        problems.push(`${where}: cannot drop ${id}, no earlier migration created it`);
      }
      live.delete(id);
    }
    const createdHere = new Set<string>();
    for (const def of migration.create) {
      const id = keyId(def.collection, def.name);
      if (live.has(id) || createdHere.has(id)) {
        problems.push(`${where}: duplicate index ${id}`);
      }
      createdHere.add(id);
      if (Object.keys(def.key).length === 0) problems.push(`${where}: ${id} has no key fields`);
      if (def.expireAfterSeconds !== undefined && Object.keys(def.key).length !== 1) {
        problems.push(`${where}: ${id} is a TTL index and must have exactly one key field`);
      }
      if (def.name === '_id_') problems.push(`${where}: ${id} cannot redefine the _id index`);
    }
    for (const id of createdHere) live.add(id);
  }
  return problems;
}

/** The indexes that should exist after applying `migrations` (creates minus drops). */
export function expectedIndexes(
  migrations: readonly IndexMigration[] = INDEX_MIGRATIONS,
): IndexDefinition[] {
  const byId = new Map<string, IndexDefinition>();
  for (const migration of migrations) {
    // Drops first, matching how migrations are applied.
    for (const dropped of migration.drop ?? [])
      byId.delete(keyId(dropped.collection, dropped.name));
    for (const def of migration.create) byId.set(keyId(def.collection, def.name), def);
  }
  return [...byId.values()];
}

function createOptions(def: IndexDefinition): mongo.CreateIndexesOptions {
  return {
    name: def.name,
    ...(def.unique ? { unique: true } : {}),
    ...(def.sparse ? { sparse: true } : {}),
    ...(def.expireAfterSeconds === undefined ? {} : { expireAfterSeconds: def.expireAfterSeconds }),
    ...(def.partialFilterExpression
      ? { partialFilterExpression: { ...def.partialFilterExpression } }
      : {}),
  };
}

export interface ApplyResult {
  appliedVersions: number[];
  createdIndexes: number;
  droppedIndexes: number;
}

async function appliedVersions(db: Db): Promise<Set<number>> {
  const docs = await db
    .collection<{ _id: number }>(INDEX_LEDGER_COLLECTION)
    .find({}, { projection: { _id: 1 } })
    .toArray();
  return new Set(docs.map((doc) => doc._id));
}

/**
 * Applies every migration that is not yet recorded in the ledger, in version order.
 * Safe to run repeatedly and from several instances at once: creating an identical index is a
 * no-op, and a migration is recorded only after all of its indexes exist.
 *
 * It never drops an index to "fix" a mismatch. If an index with the same name but different
 * options already exists, MongoDB raises IndexOptionsConflict and the run stops, so a person
 * decides how to migrate it.
 */
export async function applyIndexMigrations(
  db: Db,
  migrations: readonly IndexMigration[] = INDEX_MIGRATIONS,
): Promise<ApplyResult> {
  const problems = validateMigrations(migrations);
  if (problems.length > 0)
    throw new Error(`Invalid index migrations:\n  - ${problems.join('\n  - ')}`);

  const done = await appliedVersions(db);
  const result: ApplyResult = { appliedVersions: [], createdIndexes: 0, droppedIndexes: 0 };

  for (const migration of migrations) {
    if (done.has(migration.version)) continue;

    // Drops first, so a migration can replace an index (drop the old one, create the new one).
    for (const dropped of migration.drop ?? []) {
      try {
        await db.collection(dropped.collection).dropIndex(dropped.name);
        result.droppedIndexes += 1;
      } catch (err) {
        const code = (err as { code?: number }).code;
        if (code === undefined || !ID_NOT_FOUND_CODES.has(code)) throw err;
      }
    }
    for (const def of migration.create) {
      await db.collection(def.collection).createIndex({ ...def.key }, createOptions(def));
      result.createdIndexes += 1;
    }

    await db.collection<{ _id: number }>(INDEX_LEDGER_COLLECTION).updateOne(
      { _id: migration.version },
      {
        $setOnInsert: {
          description: migration.description,
          appliedAt: new Date(),
          created: migration.create.length,
          dropped: migration.drop?.length ?? 0,
        },
      },
      { upsert: true },
    );
    result.appliedVersions.push(migration.version);
  }
  return result;
}

interface ActualIndex {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Record<string, unknown>;
}

/** JSON with sorted object keys, so equal filters compare equal regardless of key order. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Comparable form. Key ORDER is significant for compound indexes, so keys stay as ordered pairs. */
function fingerprint(index: {
  key: Readonly<Record<string, unknown>>;
  unique?: boolean | undefined;
  sparse?: boolean | undefined;
  expireAfterSeconds?: number | undefined;
  partialFilterExpression?: Readonly<Record<string, unknown>> | undefined;
}): string {
  return stable({
    key: Object.entries(index.key),
    unique: index.unique === true,
    sparse: index.sparse === true,
    ttl: index.expireAfterSeconds ?? null,
    partial: index.partialFilterExpression ?? null,
  });
}

export interface IndexMismatch {
  index: string;
  expected: string;
  actual: string;
}

export interface VerifyReport {
  /** True when nothing is missing or different and every migration is recorded as applied. */
  ok: boolean;
  /** Expected indexes that do not exist, as `collection.name`. */
  missing: string[];
  /** Indexes that exist under the expected name but with different keys or options. */
  mismatched: IndexMismatch[];
  /** Indexes present in the database that no migration defines (hand-made, or from old code). */
  unexpected: string[];
  /** Migration versions that are defined but not recorded in the ledger. */
  pendingVersions: number[];
}

async function listActual(db: Db, collection: string): Promise<ActualIndex[]> {
  try {
    return (await db.collection(collection).listIndexes().toArray()) as ActualIndex[];
  } catch (err) {
    if ((err as { code?: number }).code === 26) return []; // collection does not exist yet
    throw err;
  }
}

/**
 * Compares the database with the migrations: missing indexes, indexes with different options,
 * unmanaged extras and unapplied versions. Read-only.
 */
export async function verifyIndexes(
  db: Db,
  migrations: readonly IndexMigration[] = INDEX_MIGRATIONS,
): Promise<VerifyReport> {
  const expected = expectedIndexes(migrations);
  const byCollection = new Map<string, IndexDefinition[]>();
  for (const def of expected) {
    byCollection.set(def.collection, [...(byCollection.get(def.collection) ?? []), def]);
  }

  const report: VerifyReport = {
    ok: true,
    missing: [],
    mismatched: [],
    unexpected: [],
    pendingVersions: [],
  };

  for (const [collection, defs] of byCollection) {
    const actual = new Map((await listActual(db, collection)).map((i) => [i.name, i]));
    for (const def of defs) {
      const found = actual.get(def.name);
      const id = keyId(collection, def.name);
      if (!found) {
        report.missing.push(id);
      } else if (fingerprint(def) !== fingerprint(found)) {
        report.mismatched.push({
          index: id,
          expected: fingerprint(def),
          actual: fingerprint(found),
        });
      }
      actual.delete(def.name);
    }
    for (const name of actual.keys()) {
      if (name !== '_id_') report.unexpected.push(keyId(collection, name));
    }
  }

  const done = await appliedVersions(db);
  report.pendingVersions = migrations.map((m) => m.version).filter((v) => !done.has(v));
  report.ok =
    report.missing.length === 0 &&
    report.mismatched.length === 0 &&
    report.pendingVersions.length === 0;
  return report;
}
