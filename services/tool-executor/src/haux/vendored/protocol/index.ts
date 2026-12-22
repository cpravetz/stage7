/**
 * HAUX protocol — single source of truth for the wire schema.
 *
 * Everything public lives in ./schema; this barrel is the package surface
 * other workspaces import (`@haux/protocol`).
 */
export const PACKAGE_NAME = '@haux/protocol' as const;

export * from './schema';
export * from './embed';
