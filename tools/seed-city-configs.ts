import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { verifyIndexes } from '../src/database/indexes/manager.js';
import { seedCityConfigs } from '../src/modules/city-config/city-config.seed.js';

/**
 * Gives every active city without a configuration its first version from the defaults
 * (commission 5%, minimum fare 20 rupees). Existing configurations are never changed.
 * Needs `npm run db:indexes` and `npm run seed:catalog` first.
 */
async function main(): Promise<number> {
  loadDotEnv();
  await connectDatabase(getEnv());
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('Not connected to MongoDB');
    if (!(await verifyIndexes(db)).ok) {
      console.error(
        `Database "${db.databaseName}" is missing indexes (run "npm run db:indexes" first, then "npm run db:indexes:verify").`,
      );
      return 1;
    }
    const result = await seedCityConfigs();
    console.info(`Database: ${db.databaseName}`);
    console.info(`Created:  ${result.created.join(', ') || 'nothing'}`);
    console.info(`Existing: ${result.existing.join(', ') || 'nothing'} (left unchanged)`);
    return 0;
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error('seed-city-configs failed', error);
      process.exit(1);
    },
  );
}
