import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { getEnv } from '../src/config/env.js';
import { loadDotEnv } from '../src/config/load-env.js';
import { verifyIndexes } from '../src/database/indexes/manager.js';
import { AppError } from '../src/errors/app-error.js';
import { bootstrapFirstAdmin } from '../src/modules/admin/admin-bootstrap.service.js';

const USAGE = `Usage: seed-admin [--confirm-production]

Creates the first super admin. Input comes from environment variables, never from arguments,
so the password does not appear in shell history or process lists:

  ADMIN_SEED_EMAIL      login email
  ADMIN_SEED_PASSWORD   at least 12 characters, not a common password
  ADMIN_SEED_NAME       display name (default: "Super Admin")

Does nothing if an active super admin already exists. The new admin must change the password
on first login. Remove ADMIN_SEED_PASSWORD from your environment afterwards.
With NODE_ENV=production, pass --confirm-production.`;

async function main(): Promise<number> {
  if (process.argv.includes('--help')) {
    console.info(USAGE);
    return 0;
  }

  loadDotEnv();
  const email = process.env['ADMIN_SEED_EMAIL'];
  const password = process.env['ADMIN_SEED_PASSWORD'];
  if (!email || !password) {
    console.error('ADMIN_SEED_EMAIL and ADMIN_SEED_PASSWORD must be set.\n\n' + USAGE);
    return 2;
  }

  const env = getEnv();
  if (env.NODE_ENV === 'production' && !process.argv.includes('--confirm-production')) {
    console.error('Refusing to seed in production without --confirm-production.');
    return 2;
  }

  await connectDatabase(env);
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('Not connected to MongoDB');

    // Uniqueness of admins and roles depends on the indexes, so they must be in place first.
    const indexes = await verifyIndexes(db);
    if (!indexes.ok) {
      console.error(
        `Database "${db.databaseName}" is missing indexes (run "npm run db:indexes" first, then "npm run db:indexes:verify").`,
      );
      return 1;
    }

    const result = await bootstrapFirstAdmin({
      name: process.env['ADMIN_SEED_NAME'] ?? 'Super Admin',
      email,
      password,
    });
    console.info(
      result.created
        ? `Created super admin (id ${result.adminId}) in "${db.databaseName}". They must change the password at first login.`
        : `A super admin already exists (id ${result.adminId}). Nothing was changed.`,
    );
    return 0;
  } finally {
    await disconnectDatabase();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      if (error instanceof AppError) {
        console.error(
          `${error.message}${error.errors.map((e) => `\n  - ${String(e['message'])}`).join('')}`,
        );
      } else {
        console.error('seed-admin failed', error);
      }
      process.exit(1);
    },
  );
}
