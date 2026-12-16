'use strict';

const { parseObjectEntries, skipBalanced } = require('./scanner');
const { at, indentBlock } = require('./text');
const { extractSourceCode } = require('./source-extraction');
const { transformBody } = require('./transform-body');

// ---------------------------------------------------------------------------
// createCodeSkill({...}) -> createDeclarativeCodeSkill({...})
// ---------------------------------------------------------------------------

const DROP_MANIFEST_FIELDS = ['sourceCode', 'language', 'entrypoint', 'persistenceEnv'];
const DROP_OPTION_FIELDS = ['manifest', 'sourceCode', 'language', 'entrypoint', 'persistenceEnv', 'persistenceEnvVar'];

/**
 * Fill in key/value for shorthand properties (`metadata` -> `{ metadata }`).
 * parseObjectEntries only understands `key: value`; anything that is not a bare
 * identifier (a spread such as `...rest`) is left as an unrecognised entry.
 */
function expandShorthandEntries(entries) {
  for (const entry of entries) {
    if (entry.key !== null) continue;
    const name = entry.raw.trim();
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) continue;
    entry.key = name;
    entry.keyRaw = name;
    entry.valueRaw = name;
  }
  return entries;
}

function convertCall(fileText, parenIdx, constants) {
  const braceAt = fileText.indexOf('{', parenIdx);
  if (braceAt === -1) return { status: 'failed', reason: 'no options object' };
  const closeAt = skipBalanced(fileText, braceAt, '{', '}');
  const objBody = fileText.slice(braceAt + 1, closeAt - 1);
  const entries = expandShorthandEntries(parseObjectEntries(objBody));

  const manifestEntry = entries.find((e) => e.key === 'manifest');
  if (!manifestEntry || !manifestEntry.valueRaw.trim().startsWith('{')) {
    return { status: 'skipped', reason: 'no inline manifest object' };
  }

  const manifestTrimmed = manifestEntry.valueRaw.trim();
  const manifestBody = manifestTrimmed.slice(1, -1);
  const manifestEntries = expandShorthandEntries(parseObjectEntries(manifestBody));
  const sourceEntry = manifestEntries.find((e) => e.key === 'sourceCode');
  if (!sourceEntry) return { status: 'skipped', reason: 'manifest has no sourceCode' };

  const extracted = extractSourceCode(fileText, sourceEntry.valueRaw);
  if (!extracted) {
    return { status: 'failed', reason: 'could not resolve sourceCode value: ' + sourceEntry.valueRaw.trim().slice(0, 40) };
  }

  const notes = [];
  const warnings = [];
  const result = transformBody(extracted.content, constants, notes, warnings);

  const manifestLead = manifestEntry.raw.slice(0, manifestEntry.raw.length - manifestEntry.raw.replace(/^[ \t\n]+/, '').length);
  const baseIndent = manifestLead.slice(manifestLead.lastIndexOf('\n') + 1);
  const fieldIndent = baseIndent + '  ';

  const keptManifest = manifestEntries.filter((e) => !DROP_MANIFEST_FIELDS.includes(e.key));
  const manifestText = keptManifest.length
    ? '{\n' +
      keptManifest.map((e) => at(e.keyRaw.trim() + ': ' + e.valueRaw.trim(), fieldIndent)).join(',\n') +
      '\n' + baseIndent + '}'
    : '{}';

  // `manifest.configSchema` alone never reaches `Tool.configSchema`: the factory
  // only reads the top-level option, so the caller appends a post-assignment.
  const configEntry = manifestEntries.find((e) => e.key === 'configSchema');

  let envVar = null;
  const envEntry = manifestEntries.find((e) => e.key === 'persistenceEnv');
  if (envEntry) {
    const v = envEntry.valueRaw.trim().replace(/^['"]|['"]$/g, '');
    if (/^[A-Z][A-Z0-9_]*$/.test(v)) envVar = v;
  }
  if (!envVar && result.persistenceEnv) envVar = result.persistenceEnv;
  if (!envVar) {
    warnings.push('no persistenceEnv found; defaulting to STORAGE_DIR');
    envVar = 'STORAGE_DIR';
  }

  const bodyIndent = baseIndent + '    ';
  const handlerText = at(
    'handler: async function handler(input, ctx) {\n' +
    indentBlock(result.body, bodyIndent) +
    '\n' + baseIndent + '  }',
    baseIndent,
  );

  const rebuilt = [];
  for (const entry of entries) {
    if (DROP_OPTION_FIELDS.includes(entry.key)) continue;
    rebuilt.push(at(entry.raw, baseIndent).replace(/\s+$/, ''));
    if (entry.key === 'description' && !entries.some((e) => e.key === 'persistenceEnvVar')) {
      rebuilt.push(baseIndent + "persistenceEnvVar: '" + envVar + "'");
    }
  }
  rebuilt.push(baseIndent + 'manifest: ' + manifestText);
  rebuilt.push(handlerText);

  return {
    status: 'converted',
    // The original closing brace of the options object is consumed with the
    // replaced range, so the rebuilt object has to supply its own.
    replacement: '\n' + rebuilt.join(',\n') + '\n' + baseIndent + '}',
    closeAt,
    notes,
    warnings,
    envVar,
    configSchemaRef: configEntry ? configEntry.valueRaw.trim() : null,
    storeKeys: Array.from(result.storeKeys.values()),
    variableName: extracted.variableName,
  };
}

module.exports = {
  DROP_MANIFEST_FIELDS,
  DROP_OPTION_FIELDS,
  expandShorthandEntries,
  convertCall,
}
