module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.d.ts'],
  coverageDirectory: 'coverage',
  verbose: true,
  // Fresh ASSISTANT_HOME per test file so skills that declare
  // persistenceEnvVar never read or write the developer's real assistant
  // home when a suite does not pin the variable itself.
  setupFiles: ['<rootDir>/jest.setup-env.js'],
}
