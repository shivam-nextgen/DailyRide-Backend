import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDotEnv } from '../../src/config/load-env.js';

describe('loadDotEnv', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dailyride-env-'));
  const file = join(dir, '.env');
  const originalNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    delete process.env['A_LOADED_VAR'];
    delete process.env['A_PRESET_VAR'];
    process.env['NODE_ENV'] = originalNodeEnv;
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads variables from the file', () => {
    writeFileSync(file, 'A_LOADED_VAR=from-file\n');
    expect(loadDotEnv(file)).toBe(true);
    expect(process.env['A_LOADED_VAR']).toBe('from-file');
  });

  it('does not override variables that are already set', () => {
    process.env['A_PRESET_VAR'] = 'from-environment';
    writeFileSync(file, 'A_PRESET_VAR=from-file\n');
    loadDotEnv(file);
    expect(process.env['A_PRESET_VAR']).toBe('from-environment');
  });

  it('returns false when the file does not exist', () => {
    expect(loadDotEnv(join(dir, 'missing.env'))).toBe(false);
  });

  it('never loads a file in production', () => {
    process.env['NODE_ENV'] = 'production';
    writeFileSync(file, 'A_LOADED_VAR=from-file\n');
    expect(loadDotEnv(file)).toBe(false);
    expect(process.env['A_LOADED_VAR']).toBeUndefined();
  });
});
