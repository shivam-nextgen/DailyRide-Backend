import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { verifyIndexes } from '../src/database/indexes/manager.js';
import { seedCatalog } from '../src/modules/catalog/catalog.seed.js';

/**
 * Seeds India, Gujarat and Surat (all active). Idempotent: existing entries are never changed.
 * Needs the indexes first: `npm run db:indexes`.
 */
async function main(): Promise<number> {
  loadDotEnv();
  const env = getEnv();
  await connectDatabase(env);
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('Not connected to MongoDB');

    const indexes = await verifyIndexes(db);
    if (!indexes.ok) {
      console.error(
        `Database "${db.databaseName}" is missing indexes (run "npm run db:indexes" first, then "npm run db:indexes:verify").`,
      );
      return 1;
    }

    const result = await seedCatalog();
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
      console.error('seed-catalog failed', error);
      process.exit(1);
    },
  );
}
