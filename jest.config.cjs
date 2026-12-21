const base = require('./jest.base.cjs');

/** @type {import('jest').Config} */
module.exports = {
  ...base,
  roots: ['<rootDir>/tests/unit'],
  // Some unit tests do real work (scrypt hashing, parsing the OpenAPI file). 5 seconds is too tight on a busy machine.
  testTimeout: 15000,
};
