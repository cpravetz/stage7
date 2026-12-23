// ensureDefaultAdmin seeds a usable admin credential only when
// ADMIN_PASSWORD is set (the seed fails closed without it), and the
// integration suites exercise login through that seeded account.
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-in-production';

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  rootDir: '.',
  moduleDirectories: ['node_modules', 'src'],
  modulePathIgnorePatterns: ['<rootDir>/\\.kilo/.*'],
  testMatch: [
    '<rootDir>/services/brain/src/__tests__/**/*.test.ts',
    '<rootDir>/services/worker-pool/src/__tests__/**/*.test.ts',
    '<rootDir>/services/gateway/src/__tests__/**/*.test.ts',
    '<rootDir>/services/temporal/src/__tests__/**/*.test.ts',
    '<rootDir>/services/vault/src/__tests__/**/*.test.ts',
    '<rootDir>/services/artifacts/src/__tests__/**/*.test.ts',
    // Top-level artifacts integration suites (e.g. the two-tenant Mongo
    // scoping suite): colocated with the service, not under src/, so the
    // service build's rootDir: src never emits them.
    '<rootDir>/services/artifacts/__tests__/**/*.test.ts',
    '<rootDir>/services/auth/src/__tests__/**/*.test.ts',
    '<rootDir>/services/agent-runtime/src/__tests__/**/*.test.ts',
    '<rootDir>/services/tool-executor/src/__tests__/**/*.test.ts',
    '<rootDir>/services/tool-executor/__tests__/**/*.test.ts',
    '<rootDir>/tests/integration/**/*.test.ts'
  ],
  // Resolve the Docker-only `mongo` service name to a locally reachable Mongo
  // when one is available, so integration suites run without compose.
  globalSetup: '<rootDir>/tests/setup.ts',
  // Fresh ASSISTANT_HOME per test file: skills that declare
  // persistenceEnvVar must never read or write the developer's real
  // assistant home (~/.stage7/assistant-home) when a suite does not pin
  // the variable itself.
  setupFiles: ['<rootDir>/services/tool-executor/jest.setup-env.js'],
  transform: {
    '^.+\\.ts$': 'ts-jest',
  },
  moduleNameMapper: {
    '^@stage7/shared$': '<rootDir>/shared/src',
    '^@stage7/artifacts$': '<rootDir>/services/artifacts/src',
    '^@stage7/persistence$': '<rootDir>/services/artifacts/src',
  },
  forceExit: true,
};
