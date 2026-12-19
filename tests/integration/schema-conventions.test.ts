import mongoose from 'mongoose';
import {
  NOT_DELETED,
  softDeletePlugin,
  type SoftDeleteStatics,
} from '../../src/database/plugins/soft-delete.js';
import {
  createAppendOnlySchema,
  createSchema,
  defineModel,
  geoPointSchema,
  paiseField,
} from '../../src/database/schema-conventions.js';
import { useTestDatabase } from '../support/database.js';

interface Account {
  name: string;
  tags: string[];
  balancePaise: number;
  deletedAt?: Date | null;
}
const accountSchema = createSchema(
  { name: { type: String, required: true }, tags: [String], balancePaise: paiseField() },
  { collection: 'accounts' },
);
softDeletePlugin(accountSchema);
const Account = defineModel<Account>('ItAccount', accountSchema) as ReturnType<
  typeof defineModel<Account>
> &
  SoftDeleteStatics;

interface LedgerEntry {
  amountPaise: number;
  note?: string;
}
const ledgerSchema = createAppendOnlySchema(
  { amountPaise: paiseField(), note: String },
  { collection: 'ledgerEntries' },
);
const LedgerEntry = defineModel<LedgerEntry>('ItLedger', ledgerSchema);

interface Place {
  name: string;
  location: { type: 'Point'; coordinates: [number, number] };
}
const placeSchema = createSchema(
  { name: String, location: { type: geoPointSchema, required: true } },
  { collection: 'places' },
);
placeSchema.index({ location: '2dsphere' });
const Place = defineModel<Place>('ItPlace', placeSchema);

describe('model conventions against MongoDB', () => {
  useTestDatabase();

  describe('timestamps and schema version', () => {
    it('sets createdAt, updatedAt and schemaVersion, and stores UTC dates', async () => {
      const before = Date.now();
      const created = await Account.create({ name: 'a', balancePaise: 100 });
      const raw = await mongoose.connection.collection('accounts').findOne({ _id: created._id });

      expect(raw?.['schemaVersion']).toBe(1);
      expect(raw?.['createdAt']).toBeInstanceOf(Date);
      expect((raw?.['createdAt'] as Date).getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(raw?.['createdAt']).toEqual(raw?.['updatedAt']);
    });

    it('bumps updatedAt on change and leaves createdAt alone', async () => {
      const created = await Account.create({ name: 'a', balancePaise: 100 });
      const createdAt = created.get('createdAt') as Date;
      await new Promise((resolve) => setTimeout(resolve, 20));

      created.set('name', 'b');
      await created.save();
      const reloaded = await Account.findById(created._id);

      expect((reloaded?.get('createdAt') as Date).getTime()).toBe(createdAt.getTime());
      expect((reloaded?.get('updatedAt') as Date).getTime()).toBeGreaterThan(createdAt.getTime());
    });
  });

  describe('strict mode and validation', () => {
    it('refuses to save an undeclared field', async () => {
      await expect(
        Account.create({ name: 'a', balancePaise: 1, isAdmin: true } as never),
      ).rejects.toThrow(/not in schema/);
    });

    it('refuses fractional paise', async () => {
      await expect(Account.create({ name: 'a', balancePaise: 20.5 })).rejects.toThrow(
        /integer number of paise/,
      );
    });
  });

  describe('optimistic concurrency', () => {
    it('rejects the second of two conflicting saves', async () => {
      const created = await Account.create({ name: 'a', balancePaise: 100 });
      const first = await Account.findById(created._id);
      const second = await Account.findById(created._id);
      if (!first || !second) throw new Error('document missing');

      first.set('balancePaise', 200);
      await first.save();

      second.set('balancePaise', 300);
      await expect(second.save()).rejects.toMatchObject({ name: 'VersionError' });

      const final = await Account.findById(created._id);
      expect(final?.balancePaise).toBe(200);
    });
  });

  describe('append-only collections', () => {
    it('allows inserts without updatedAt or __v', async () => {
      const entry = await LedgerEntry.create({ amountPaise: 500, note: 'topup' });
      const raw = await mongoose.connection.collection('ledgerEntries').findOne({ _id: entry._id });
      expect(raw).toMatchObject({ amountPaise: 500, schemaVersion: 1 });
      expect(raw).toHaveProperty('createdAt');
      expect(raw).not.toHaveProperty('updatedAt');
      expect(raw).not.toHaveProperty('__v');
    });

    it('allows insertMany', async () => {
      await LedgerEntry.insertMany([{ amountPaise: 1 }, { amountPaise: 2 }]);
      expect(await LedgerEntry.countDocuments()).toBe(2);
    });

    it('rejects every modification and leaves the data untouched', async () => {
      const entry = await LedgerEntry.create({ amountPaise: 500 });

      await expect(LedgerEntry.updateOne({ _id: entry._id }, { amountPaise: 1 })).rejects.toThrow(
        /append-only/,
      );
      await expect(LedgerEntry.deleteMany({})).rejects.toThrow(/append-only/);
      await expect(LedgerEntry.findByIdAndUpdate(entry._id, { amountPaise: 1 })).rejects.toThrow(
        /append-only/,
      );
      await expect(LedgerEntry.findByIdAndDelete(entry._id)).rejects.toThrow(/append-only/);
      await expect(
        LedgerEntry.bulkWrite([{ updateOne: { filter: {}, update: { amountPaise: 1 } } }]),
      ).rejects.toThrow(/append-only/);

      const loaded = await LedgerEntry.findById(entry._id);
      expect(loaded).not.toBeNull();
      loaded?.set('amountPaise', 1);
      await expect(loaded?.save()).rejects.toThrow(/append-only/);

      expect((await LedgerEntry.findById(entry._id))?.amountPaise).toBe(500);
      expect(await LedgerEntry.countDocuments()).toBe(1);
    });
  });

  describe('soft delete', () => {
    it('marks a document deleted once, and repeating the call is a safe no-op', async () => {
      const account = await Account.create({ name: 'gone', balancePaise: 0 });
      const at = new Date('2026-12-19T06:30:00Z');

      expect(await Account.softDelete({ _id: account._id }, { at })).toBe(true);
      expect(await Account.softDelete({ _id: account._id })).toBe(false);

      const reloaded = await Account.findById(account._id);
      expect((reloaded?.get('deletedAt') as Date).toISOString()).toBe(at.toISOString());
    });

    it('returns false when nothing matches', async () => {
      expect(await Account.softDelete({ name: 'does-not-exist' })).toBe(false);
    });

    it('is excluded only where NOT_DELETED is used, and never hides data by itself', async () => {
      const keep = await Account.create({ name: 'keep', balancePaise: 0 });
      const drop = await Account.create({ name: 'drop', balancePaise: 0 });
      await Account.softDelete({ _id: drop._id });

      const visible = await Account.find({ ...NOT_DELETED });
      expect(visible.map((a) => a.id)).toEqual([keep.id]);
      expect(await Account.countDocuments()).toBe(2);
    });

    it('works inside a transaction and rolls back with it', async () => {
      const account = await Account.create({ name: 'tx', balancePaise: 0 });
      const session = await mongoose.startSession();
      try {
        await expect(
          session.withTransaction(async () => {
            expect(await Account.softDelete({ _id: account._id }, { session })).toBe(true);
            throw new Error('abort');
          }),
        ).rejects.toThrow('abort');
      } finally {
        await session.endSession();
      }
      expect((await Account.findById(account._id))?.get('deletedAt')).toBeNull();
    });
  });

  describe('GeoJSON points', () => {
    it('stores [longitude, latitude] and supports 2dsphere queries', async () => {
      await Place.createIndexes();
      await Place.create([
        { name: 'Surat station', location: { coordinates: [72.8311, 21.2049] } },
        { name: 'Mumbai', location: { coordinates: [72.8777, 19.076] } },
      ]);

      const near = await Place.find({
        location: {
          $near: {
            $geometry: { type: 'Point', coordinates: [72.83, 21.17] },
            $maxDistance: 10_000,
          },
        },
      });
      expect(near.map((p) => p.name)).toEqual(['Surat station']);
    });

    it('rejects swapped coordinates before they reach the database', async () => {
      await expect(
        Place.create({ name: 'bad', location: { coordinates: [21.2049, 172.8] } }),
      ).rejects.toThrow(/longitude, latitude/);
    });
  });
});
