'use strict';

const fs = require('fs');
const { collectModuleConstants } = require('./constants');
const { convertCall } = require('./manifest-convert');

// ---------------------------------------------------------------------------
// File driver
// ---------------------------------------------------------------------------

function transformFile(filePath, options) {
  const original = fs.readFileSync(filePath, 'utf8');
  const log = { file: filePath, calls: [], warnings: [], variableName: null };

  let text = original;
  let changed = false;
  let guard = 0;

  for (;;) {
    guard += 1;
    if (guard > 100) { log.warnings.push('aborted after 100 passes'); break; }

    const re = /(?<![A-Za-z0-9_$])createCodeSkill(?![A-Za-z0-9_$])\s*\(/g;
    const m = re.exec(text);
    if (!m) break;

    // `const TOOL = createCodeSkill({...})` -- needed for the post-assignment.
    const declMatch = new RegExp(
      '(?:export\\s+)?const\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?::[^=]+)?=\\s*$',
    ).exec(text.slice(0, m.index));

    let result;
    try {
      result = convertCall(text, m.index + 'createCodeSkill'.length, collectModuleConstants(text));
    } catch (err) {
      result = { status: 'failed', reason: (err && err.message) || String(err) };
    }

    if (!result || result.status !== 'converted') {
      log.warnings.push('skipped createCodeSkill at offset ' + m.index + ': ' + ((result && result.reason) || 'unknown reason'));
      text = text.slice(0, m.index) + 'createCodeSkill__SKIPPED__' + text.slice(m.index + 'createCodeSkill'.length);
      continue;
    }

    log.calls.push(result);
    if (result.variableName && !log.variableName) log.variableName = result.variableName;
    for (const w of result.warnings) log.warnings.push(w);

    const braceAt = text.indexOf('{', m.index);
    // Where the call's closing `)` lands in the NEW text. `createCodeSkill` is
    // 12 chars shorter than `createDeclarativeCodeSkill`, so the options object
    // shifts right by that delta before the replacement is spliced in.
    const nameDelta = 'createDeclarativeCodeSkill'.length - 'createCodeSkill'.length;
    const callEnd = braceAt + 1 + nameDelta + result.replacement.length;
    text =
      text.slice(0, m.index) + 'createDeclarativeCodeSkill' +
      text.slice(m.index + 'createCodeSkill'.length, braceAt + 1) +
      result.replacement +
      text.slice(result.closeAt);

    if (result.configSchemaRef && declMatch) {
      // Skip the call's closing `)` and any statement semicolon.
      const afterCall = /^\s*\)\s*;?/.exec(text.slice(callEnd));
      const insertAt = callEnd + (afterCall ? afterCall[0].length : 0);
      const declIndent = (text.slice(0, declMatch.index).match(/\n([ \t]*)$/) || ['', ''])[1];
      text =
        text.slice(0, insertAt) +
        '\n' + declIndent + declMatch[1] + '.configSchema = ' + result.configSchemaRef + ';' +
        text.slice(insertAt);
      log.warnings.push(
        'added `' + declMatch[1] + '.configSchema = ' + result.configSchemaRef +
        '` (manifest.configSchema does not populate Tool.configSchema)',
      );
    }
    changed = true;
  }

  text = text.replace(/createCodeSkill__SKIPPED__/g, 'createCodeSkill');

  if (changed) {
    text = text.replace(
      /import\s*\{([^}]*)\}\s*from\s*(['"][^'"]*code-skill-factory['"])\s*;/,
      (all, names, mod) => {
        const list = names.split(',').map((s) => s.trim()).filter(Boolean);
        const idx = list.indexOf('createCodeSkill');
        if (idx === -1) return all;
        list[idx] = 'createDeclarativeCodeSkill';
        list.sort((a, b) => a.localeCompare(b));
        return 'import { ' + list.join(', ') + ' } from ' + mod + ';';
      },
    );
    text = text.replace(/(?<![A-Za-z0-9_$])createCodeSkill(?![A-Za-z0-9_$])\s*\(/g, 'createDeclarativeCodeSkill(');

    if (log.variableName) {
      const re = new RegExp(
        '\\n(?:/\\*\\*[\\s\\S]*?\\*/\\n)?(?:export\\s+)?const\\s+' + log.variableName + '\\s*=\\s*`[\\s\\S]*?`;[ \\t]*\\n',
      );
      if (re.test(text)) {
        text = text.replace(re, '\n');
        log.warnings.push('removed now-unused source constant ' + log.variableName);
      }
    }
    text = text.replace(/\n{3,}/g, '\n\n');
  }

  log.changed = changed;
  log.output = text;
  if (!changed) return log;

  if (options.stdout) process.stdout.write(text);
  else if (!options.dryRun) fs.writeFileSync(filePath, text);
  return log;
}

module.exports = {
  transformFile,
}
