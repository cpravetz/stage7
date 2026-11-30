module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/__tests__/**/*.test.ts', '<rootDir>/__tests__/**/*.test.ts'],
  moduleNameMapper: {
    '^@stage7/shared$': '<rootDir>/../../shared/src',
    '^@stage7/shared/(.*)$': '<rootDir>/../../shared/src/$1',
  },
}
