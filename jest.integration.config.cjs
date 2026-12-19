const base = require('./jest.base.cjs');

/** @type {import('jest').Config} */
module.exports = {
  ...base,
  roots: ['<rootDir>/tests/integration'],
  setupFiles: ['<rootDir>/tests/support/setup-external.ts'],
  testTimeout: 30000,
};
