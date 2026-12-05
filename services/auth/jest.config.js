// ensureDefaultAdmin seeds a usable admin credential only when
// ADMIN_PASSWORD is set (the seed fails closed without it), and several
// tests exercise login through that seeded account.
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-in-production';

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // Discover both layouts: top-level __tests__/ and tests colocated under src/.
  testMatch: ['<rootDir>/src/__tests__/**/*.test.ts', '<rootDir>/__tests__/**/*.test.ts'],
  transform: {
    // Type-check against tsconfig.jest.json so ts-jest resolves @stage7/*
    // through src/ — the same mapping jest's moduleNameMapper applies at
    // runtime. Without it a stale shared/dist produces phantom TS2305s.
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/../../tsconfig.jest.json' }],
  },
  moduleNameMapper: {
    '^@stage7/shared$': '<rootDir>/../../shared/src',
  },
};
