import mongoose from 'mongoose';
import { TEST_DB_PREFIX, useTestDatabase } from '../support/database.js';

/**
 * Integration-layer example: a real MongoDB database that belongs to this file only.
 * Every collection is emptied before each test, and the database is dropped at the end.
 */
describe('isolated test database', () => {
  const testDb = useTestDatabase();
  const items = () => mongoose.connection.collection('items');

  it('runs against a throwaway database, never the application database', () => {
    expect(mongoose.connection.name).toBe(testDb.name);
    expect(mongoose.connection.name.startsWith(TEST_DB_PREFIX)).toBe(true);
  });

  it('writes data (first test)', async () => {
    await items().insertMany([{ n: 1 }, { n: 2 }]);
    expect(await items().countDocuments()).toBe(2);
  });

  it('starts every test with empty collections (previous test left 2 documents)', async () => {
    expect(await items().countDocuments()).toBe(0);
  });

  it('supports transactions in the isolated database', async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await items().insertOne({ n: 1 }, { session });
      });
    } finally {
      await session.endSession();
    }
    expect(await items().countDocuments()).toBe(1);
  });
});
