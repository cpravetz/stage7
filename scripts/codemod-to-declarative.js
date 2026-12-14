#!/usr/bin/env node
'use strict';

/**
 * Codemod: createCodeSkill(...) -> createDeclarativeCodeSkill({ ..., handler(input, ctx) {...} })
 *
 * Usage:
 *   node scripts/codemod-to-declarative.js <file.ts> [file2.ts ...]
 *   node scripts/codemod-to-declarative.js --dry-run <file.ts>
 *   node scripts/codemod-to-declarative.js --stdout <file.ts>
 *
 * Imperative skill bodies shipped as `manifest.sourceCode` strings become real
 * TypeScript handler bodies. The runtime already provides the storage dir,
 * store read/write, tool delegation and rendering, so the hand-rolled fs/path
 * shims are rewritten onto `ctx.store`, `ctx.delegate` and `ctx.render`.
 */

const { main } = require('./codemod-to-declarative/cli');

main(process.argv.slice(2));
