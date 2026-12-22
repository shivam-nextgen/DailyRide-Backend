import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { verifyIndexes } from '../src/database/indexes/manager.js';
import { seedDocumentTypes } from '../src/modules/driver/document.seed.js';

/**
 * Creates the driver document types (driving licence, government ID) that are missing. Existing types are never
 * changed. Needs `npm run db:indexes` first.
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
    const result = await seedDocumentTypes();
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
      console.error('seed-document-types failed', error);
      process.exit(1);
    },
  );
}
