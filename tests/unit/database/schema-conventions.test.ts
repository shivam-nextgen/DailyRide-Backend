import { Schema, type Document } from 'mongoose';
import {
  countField,
  createAppendOnlySchema,
  createSchema,
  defineModel,
  enumField,
  geoPointSchema,
  isLngLat,
  lockFields,
  paiseField,
  refField,
} from '../../../src/database/schema-conventions.js';
import { NOT_DELETED, softDeletePlugin } from '../../../src/database/plugins/soft-delete.js';
import { UserRole } from '../../../src/types/enums.js';

interface Thing {
  name: string;
  farePaise: number;
  role: string;
  seats: number;
}

const thingSchema = createSchema(
  {
    name: { type: String, required: true },
    farePaise: paiseField(),
    role: enumField(UserRole, { default: 'passenger' }),
    seats: countField({ default: 1, min: 1 }),
    owner: refField('users', { required: false }),
    location: { type: geoPointSchema, required: false },
  },
  { collection: 'things' },
);
const Thing = defineModel<Thing>('UnitThing', thingSchema);

const ledgerSchema = createAppendOnlySchema(
  { amountPaise: paiseField(), note: { type: String } },
  { collection: 'unitLedger', schemaVersion: 3 },
);
const Ledger = defineModel<{ amountPaise: number; note?: string }>('UnitLedger', ledgerSchema);

const validThing = { name: 'a', farePaise: 2000 };
const errorPaths = (doc: Document): string[] => Object.keys(doc.validateSync()?.errors ?? {});

describe('createSchema', () => {
  it('applies the shared options', () => {
    expect(thingSchema.get('strict')).toBe('throw');
    expect(thingSchema.get('timestamps')).toBe(true);
    expect(thingSchema.get('optimisticConcurrency')).toBe(true);
    expect(thingSchema.get('minimize')).toBe(false);
    expect(thingSchema.get('collection')).toBe('things');
  });

  it('adds createdAt, updatedAt and a default schemaVersion of 1', () => {
    expect(thingSchema.path('createdAt')).toBeDefined();
    expect(thingSchema.path('updatedAt')).toBeDefined();
    expect(new Thing(validThing).get('schemaVersion')).toBe(1);
  });

  it('rejects collection names that are not camelCase', () => {
    for (const bad of ['Things', 'wallet_holds', 'wallet-holds', '1things', '', 'a b']) {
      expect(() => createSchema({}, { collection: bad })).toThrow(/camelCase/);
    }
    expect(() => createSchema({}, { collection: 'walletHolds' })).not.toThrow();
  });

  it('refuses unknown fields instead of silently dropping them', () => {
    expect(() => new Thing({ ...validThing, isAdmin: true })).toThrow(/not in schema/);
  });

  it('serialises without __v and with id instead of _id', () => {
    const json = new Thing(validThing).toJSON() as unknown as Record<string, unknown>;
    expect(json).not.toHaveProperty('__v');
    expect(json).not.toHaveProperty('_id');
    expect(json['id']).toMatch(/^[0-9a-f]{24}$/);
    expect(json['name']).toBe('a');
  });

  it('defineModel returns the same model when called twice', () => {
    expect(defineModel<Thing>('UnitThing', thingSchema)).toBe(Thing);
  });
});

describe('paiseField', () => {
  it('accepts integer paise', () => {
    expect(errorPaths(new Thing({ ...validThing, farePaise: 0 }))).toEqual([]);
    expect(errorPaths(new Thing({ ...validThing, farePaise: 2000 }))).toEqual([]);
  });

  it.each([20.5, -1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])('rejects %s', (value) => {
    expect(errorPaths(new Thing({ ...validThing, farePaise: value }))).toEqual(['farePaise']);
  });

  it('is required by default', () => {
    expect(errorPaths(new Thing({ name: 'a' }))).toEqual(['farePaise']);
  });
});

describe('enumField, countField and refField', () => {
  it('restricts a string to the shared enum and applies the default', () => {
    expect(new Thing(validThing).role).toBe('passenger');
    expect(errorPaths(new Thing({ ...validThing, role: 'driver' }))).toEqual([]);
    expect(errorPaths(new Thing({ ...validThing, role: 'admin' }))).toEqual(['role']);
  });

  it('keeps counts integer and above the minimum', () => {
    expect(errorPaths(new Thing({ ...validThing, seats: 3 }))).toEqual([]);
    expect(errorPaths(new Thing({ ...validThing, seats: 0 }))).toEqual(['seats']);
    expect(errorPaths(new Thing({ ...validThing, seats: 1.5 }))).toEqual(['seats']);
  });

  it('casts ObjectId references and rejects garbage', () => {
    expect(errorPaths(new Thing({ ...validThing, owner: '507f1f77bcf86cd799439011' }))).toEqual([]);
    expect(errorPaths(new Thing({ ...validThing, owner: 'not-an-id' }))).toEqual(['owner']);
  });
});

describe('GeoJSON points', () => {
  it.each([
    [[72.8311, 21.1702], true], // Surat: longitude first
    [[-180, -90], true],
    [[180, 90], true],
    [[21.1702, 172.8], false], // latitude and longitude swapped, latitude out of range
    [[0, 90.0001], false],
    [[180.0001, 0], false],
    [[72.8], false],
    [[72.8, 21.1, 5], false],
    [[NaN, 0], false],
    [[Infinity, 0], false],
    [['72.8', '21.1'], false],
    [[], false],
    ['72.8,21.1', false],
  ])('isLngLat(%j) = %s', (value, expected) => {
    expect(isLngLat(value)).toBe(expected);
  });

  it('validates a point embedded in a document and defaults its type to Point', () => {
    const ok = new Thing({ ...validThing, location: { coordinates: [72.8311, 21.1702] } });
    expect(errorPaths(ok)).toEqual([]);
    expect(ok.get('location.type')).toBe('Point');
  });

  it('rejects swapped or out-of-range coordinates and a wrong type', () => {
    const swapped = new Thing({ ...validThing, location: { coordinates: [21.1702, 172.8] } });
    expect(errorPaths(swapped)).toEqual(['location.coordinates']);
    const wrongType = new Thing({
      ...validThing,
      location: { type: 'Polygon', coordinates: [72.8, 21.1] },
    });
    expect(errorPaths(wrongType)).toEqual(['location.type']);
  });
});

describe('createAppendOnlySchema', () => {
  it('has createdAt but no updatedAt and no version key', () => {
    expect(ledgerSchema.path('createdAt')).toBeDefined();
    expect(ledgerSchema.path('updatedAt')).toBeUndefined();
    expect(ledgerSchema.get('versionKey')).toBe(false);
  });

  it('records the schema version it was created with', () => {
    expect(new Ledger({ amountPaise: 100 }).get('schemaVersion')).toBe(3);
  });

  it.each([
    ['updateOne', () => Ledger.updateOne({}, { $set: { note: 'x' } }).exec()],
    ['updateMany', () => Ledger.updateMany({}, { $set: { note: 'x' } }).exec()],
    ['findOneAndUpdate', () => Ledger.findOneAndUpdate({}, { $set: { note: 'x' } }).exec()],
    ['findOneAndReplace', () => Ledger.findOneAndReplace({}, { amountPaise: 1 }).exec()],
    ['replaceOne', () => Ledger.replaceOne({}, { amountPaise: 1 }).exec()],
    ['deleteOne', () => Ledger.deleteOne({}).exec()],
    ['deleteMany', () => Ledger.deleteMany({}).exec()],
    ['findOneAndDelete', () => Ledger.findOneAndDelete({}).exec()],
    ['bulkWrite', () => Ledger.bulkWrite([{ insertOne: { document: { amountPaise: 1 } } }])],
  ])('blocks %s', async (_name, run) => {
    await expect(run()).rejects.toThrow(/append-only/);
  });

  it('blocks re-saving, updating and deleting an existing document', async () => {
    const existing = Ledger.hydrate({ _id: '507f1f77bcf86cd799439011', amountPaise: 100 });
    existing.set('note', 'changed');
    await expect(existing.save()).rejects.toThrow(/append-only/);
    await expect(existing.updateOne({ $set: { note: 'x' } }).exec()).rejects.toThrow(/append-only/);
    await expect(existing.deleteOne()).rejects.toThrow(/append-only/);
  });
});

describe('softDeletePlugin', () => {
  const schema = createSchema({ name: String }, { collection: 'softThings' });
  softDeletePlugin(schema);

  it('adds deletedAt, defaulting to null, and the softDelete static', () => {
    expect(schema.path('deletedAt')).toBeDefined();
    expect(typeof schema.statics['softDelete']).toBe('function');
    const model = defineModel<{ name: string }>('UnitSoft', schema);
    expect(model.hydrate({ name: 'x' }).get('deletedAt')).toBeNull();
  });

  it('exposes a frozen filter for excluding deleted documents', () => {
    expect(NOT_DELETED).toEqual({ deletedAt: null });
    expect(Object.isFrozen(NOT_DELETED)).toBe(true);
  });

  it('is a plain Mongoose schema (no hidden query hooks)', () => {
    expect(schema).toBeInstanceOf(Schema);
    const internals = schema as unknown as { s: { hooks: { hasHooks(name: string): boolean } } };
    expect(internals.s.hooks.hasHooks('find')).toBe(false);
  });
});

describe('lockFields', () => {
  const lockedSchema = createSchema(
    {
      code: { type: String, immutable: true },
      shape: {
        type: new Schema({ type: String, points: [Number] }, { _id: false }),
        immutable: true,
      },
      name: String,
    },
    { collection: 'lockedThings' },
  );
  lockFields(lockedSchema, ['code', 'shape']);
  const Locked = defineModel<{ code: string; name: string }>('UnitLocked', lockedSchema);

  it.each([
    ['$set on the field', () => Locked.updateOne({}, { $set: { code: 'B' } }).exec()],
    ['a plain update of the field', () => Locked.updateOne({}, { code: 'B' }).exec()],
    ['$unset on the field', () => Locked.updateOne({}, { $unset: { code: 1 } }).exec()],
    [
      '$set into a locked sub-document',
      () => Locked.updateOne({}, { $set: { 'shape.points': [1] } }).exec(),
    ],
    [
      '$set replacing a locked sub-document',
      () => Locked.updateOne({}, { $set: { shape: { type: 'x', points: [] } } }).exec(),
    ],
    [
      '$set of a parent that contains a locked field',
      () => Locked.updateMany({}, { $set: { shape: {} } }).exec(),
    ],
    ['findOneAndUpdate', () => Locked.findOneAndUpdate({}, { $set: { code: 'B' } }).exec()],
    ['updateMany', () => Locked.updateMany({}, { $set: { code: 'B' } }).exec()],
    [
      'an aggregation-pipeline update',
      () => Locked.updateOne({}, [{ $set: { name: 'x' } }], { updatePipeline: true }).exec(),
    ],
    ['replaceOne', () => Locked.replaceOne({}, { code: 'B', name: 'x' }).exec()],
    ['findOneAndReplace', () => Locked.findOneAndReplace({}, { code: 'B', name: 'x' }).exec()],
    [
      'bulkWrite updateOne',
      () => Locked.bulkWrite([{ updateOne: { filter: {}, update: { $set: { code: 'B' } } } }]),
    ],
    [
      'bulkWrite updateMany on a sub-path',
      () =>
        Locked.bulkWrite([{ updateMany: { filter: {}, update: { $set: { 'shape.type': 'q' } } } }]),
    ],
    [
      'bulkWrite replaceOne',
      () =>
        Locked.bulkWrite([{ replaceOne: { filter: {}, replacement: { code: 'B', name: 'x' } } }]),
    ],
  ])('rejects %s', async (_label, run) => {
    await expect(run()).rejects.toThrow(/is locked and cannot be modified|locked/);
  });

  it('names the field that was touched', async () => {
    await expect(Locked.updateOne({}, { $set: { code: 'B' } }).exec()).rejects.toThrow(
      'Field "code" is locked',
    );
    await expect(Locked.updateOne({}, { $set: { 'shape.points': [1] } }).exec()).rejects.toThrow(
      'Field "shape" is locked',
    );
  });

  it('ignores an attempt to change an immutable field on a loaded document', () => {
    const doc = Locked.hydrate({ _id: '507f1f77bcf86cd799439011', code: 'A', name: 'n' });
    doc.set('code', 'B');
    expect(doc.code).toBe('A');
  });
});
