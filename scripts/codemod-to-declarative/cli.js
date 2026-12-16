'use strict';

const { transformFile } = require('./file-driver');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const options = { dryRun: false, stdout: false };
  const files = [];
  for (const arg of argv) {
    if (arg === '--dry-run' || arg === '-n') options.dryRun = true;
    else if (arg === '--stdout') options.stdout = true;
    else files.push(arg);
  }

  if (files.length === 0) {
    process.stderr.write('usage: node scripts/codemod-to-declarative.js [--dry-run|--stdout] <file.ts> [file.ts ...]\n');
    process.exitCode = 1;
    return;
  }

  let converted = 0;
  let failed = 0;

  for (const file of files) {
    process.stdout.write('\n' + file + '\n');
    const fs = require('fs');
    if (!fs.existsSync(file)) {
      process.stdout.write('  ! file not found\n');
      failed += 1;
      continue;
    }
    let log;
    try {
      log = transformFile(file, options);
    } catch (err) {
      process.stdout.write('  ! failed: ' + ((err && err.message) || String(err)) + '\n');
      failed += 1;
      continue;
    }
    if (!log.changed) {
      process.stdout.write('  = no createCodeSkill call converted\n');
      for (const w of log.warnings) process.stdout.write('    ! ' + w + '\n');
      failed += 1;
      continue;
    }
    for (const call of log.calls) {
      process.stdout.write('  -> converted (persistenceEnvVar: ' + call.envVar + ')\n');
      for (const key of call.storeKeys) process.stdout.write('     store key: ' + key + '\n');
      for (const note of call.notes) process.stdout.write('     - ' + note + '\n');
    }
    for (const w of log.warnings) process.stdout.write('  ! ' + w + '\n');
    process.stdout.write('  ' + (options.dryRun ? 'dry run, file untouched' : options.stdout ? 'written to stdout' : 'file updated in place') + '\n');
    converted += 1;
  }

  process.stdout.write('\n' + converted + ' file(s) converted, ' + failed + ' skipped or failed\n');
  if (failed > 0) process.exitCode = 1;
}

module.exports = {
  main,
}
