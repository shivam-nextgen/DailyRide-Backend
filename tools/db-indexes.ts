import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { INDEX_MIGRATIONS } from '../src/database/indexes/definitions.js';
import {
  applyIndexMigrations,
  expectedIndexes,
  validateMigrations,
  verifyIndexes,
} from '../src/database/indexes/manager.js';

const USAGE = `Usage: db-indexes <command> [--strict]

  apply    Create the indexes of every migration that is not applied yet
  verify   Compare the database with the definitions (read-only). Exit code 1 when anything is
           missing, different or unapplied. --strict also fails on indexes nobody defined.
  status   Same report as verify, never fails`;

async function main(): Promise<number> {
  const [command, ...flags] = process.argv.slice(2);
  if (command !== 'apply' && command !== 'verify' && command !== 'status') {
    console.error(USAGE);
    return 2;
  }
  const strict = flags.includes('--strict');

  const problems = validateMigrations(INDEX_MIGRATIONS);
  if (problems.length > 0) {
    console.error(`Index definitions are invalid:\n  - ${problems.join('\n  - ')}`);
    return 1;
  }

  loadDotEnv();
  const env = getEnv();
  await connectDatabase(env);
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('Not connected to MongoDB');
    console.info(`Database: ${db.databaseName}`);

    if (command === 'apply') {
      const result = await applyIndexMigrations(db);
      console.info(
        result.appliedVersions.length === 0
          ? 'Nothing to apply: all index migrations are already recorded.'
          : `Applied versions ${result.appliedVersions.join(', ')}: ` +
              `${String(result.createdIndexes)} index(es) created or confirmed, ${String(result.droppedIndexes)} dropped.`,
      );
    }

    const report = await verifyIndexes(db);
    console.info(
      `Defined indexes: ${String(expectedIndexes().length)}. ` +
        `Missing: ${String(report.missing.length)}, different: ${String(report.mismatched.length)}, ` +
        `unmanaged: ${String(report.unexpected.length)}, unapplied versions: ${String(report.pendingVersions.length)}.`,
    );
    for (const name of report.missing) console.error(`  missing:    ${name}`);
    for (const m of report.mismatched)
      console.error(
        `  different:  ${m.index}\n    expected ${m.expected}\n    actual   ${m.actual}`,
      );
    for (const name of report.unexpected) console.warn(`  unmanaged:  ${name}`);
    for (const version of report.pendingVersions)
      console.error(`  unapplied:  migration v${String(version)}`);

    if (command === 'status') return 0;
    if (!report.ok || (strict && report.unexpected.length > 0)) return 1;
    console.info('Indexes verified.');
    return 0;
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error('db-indexes failed', err);
      process.exit(1);
    },
  );
}
