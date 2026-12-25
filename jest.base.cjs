/**
 * Shared Jest settings. Each test layer has its own config that extends this one:
 *   jest.config.cjs              unit        tests/unit          no external services
 *   jest.integration.config.cjs  integration tests/integration   real MongoDB and Redis
 *   jest.e2e.config.cjs          e2e         tests/e2e           real HTTP server plus real dependencies
 */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/*.test.ts'],
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^@/(.*)\\.js$': '<rootDir>/src/$1',
    '^@/(.*)$': '<rootDir>/src/$1',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.ts$': ['ts-jest', { useESM: true, tsconfig: 'tsconfig.json' }],
  },
};
