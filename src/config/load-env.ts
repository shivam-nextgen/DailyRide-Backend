import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/**
 * Loads a local `.env` file into process.env for development and tests.
 * Variables that are already set are never overridden, so real environment values win.
 * Skipped in production, where configuration must come from the platform's secret store.
 * Returns true when a file was loaded.
 */
export function loadDotEnv(path = '.env'): boolean {
  if (process.env['NODE_ENV'] === 'production' || !existsSync(path)) return false;
  for (const [key, value] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) {
    process.env[key] ??= value;
  }
  return true;
}
