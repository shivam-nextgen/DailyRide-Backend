import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { verifyIndexes } from '../src/database/indexes/manager.js';
import { AppError } from '../src/errors/app-error.js';
import { seedServiceAreas } from '../src/modules/service-areas/service-area.seed.js';

const DEFAULT_DIRECTORY = fileURLToPath(new URL('../data/service-areas', import.meta.url));

/**
 * Loads the boundary files in data/service-areas (or the directory given as the first argument) and
 * makes each the live version of its zone. Needs the indexes (`npm run db:indexes`) and the city in the
 * catalog (`npm run seed:catalog`).
 */
async function main(): Promise<number> {
  loadDotEnv();
  const directory = process.argv[2] ?? DEFAULT_DIRECTORY;
  const env = getEnv();
  await connectDatabase(env);
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('Not connected to MongoDB');

    if (!(await verifyIndexes(db)).ok) {
      console.error(
        `Database "${db.databaseName}" is missing indexes (run "npm run db:indexes" first, then "npm run db:indexes:verify").`,
      );
      return 1;
    }

    const result = await seedServiceAreas(directory);
    console.info(`Database: ${db.databaseName}`);
    console.info(`Created:   ${result.created.join(', ') || 'nothing'}`);
    console.info(`Unchanged: ${result.unchanged.join(', ') || 'nothing'}`);
    return 0;
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      if (error instanceof AppError)
        console.error(
          `${error.message}${error.errors.map((e) => `\n  - ${JSON.stringify(e)}`).join('')}`,
        );
      else console.error('seed-service-areas failed', error);
      process.exit(1);
    },
  );
}
