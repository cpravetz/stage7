'use strict';

const { topLevelSplit } = require('./scanner');

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/**
 * Place an entry at `indent` while leaving the absolute indentation of its
 * continuation lines untouched (they still sit where the original file had them).
 */
function at(text, indent) {
  return indent + text.replace(/^[ \t\n]+/, '');
}

function indentBlock(text, indent) {
  return text
    .split('\n')
    .map((line) => (line.trim().length ? indent + line : line))
    .join('\n');
}

/** Remove up to `count` leading spaces from every non-blank line. */
function dedent(text, count) {
  const re = new RegExp('^[ \\t]{0,' + count + '}');
  return text.split('\n').map((line) => (line.trim() ? line.replace(re, '') : line)).join('\n');
}

function trimBlankEdges(text) {
  const lines = text.split('\n');
  let a = 0;
  let b = lines.length;
  while (a < b && lines[a].trim() === '') a += 1;
  while (b > a && lines[b - 1].trim() === '') b -= 1;
  return lines.slice(a, b).join('\n');
}

/** Undo the escaping applied when a JS body was embedded in a template literal. */
function unescapeTemplateBody(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (c !== '\\') { out += c; continue; }
    const next = raw[i + 1];
    if (next === '`') { out += '`'; i += 1; continue; }
    if (next === '$' && raw[i + 2] === '{') { out += '${'; i += 2; continue; }
    out += next === undefined ? '' : next;
    i += 1;
  }
  return out;
}

function splitArgs(args) {
  return topLevelSplit(args, ',').map((a) => a.trim()).filter((a) => a.length);
}

module.exports = {
  at,
  indentBlock,
  dedent,
  trimBlankEdges,
  unescapeTemplateBody,
  splitArgs,
}
