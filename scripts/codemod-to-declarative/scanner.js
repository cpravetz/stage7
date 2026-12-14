'use strict';

// ---------------------------------------------------------------------------
// Minimal JS scanner: balanced delimiters and top-level object entry splitting
// without tripping over strings, template literals, comments or regex bodies.
// ---------------------------------------------------------------------------

const RE_REGEX_ALLOWED_BEFORE = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*',
  '%', '~', '^', '<', '>', '\n',
]);

function isIdentChar(c) {
  return !!c && /[A-Za-z0-9_$]/.test(c);
}

function skipQuoted(src, i) {
  const quote = src[i];
  i += 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i + 1;
    i += 1;
  }
  return i;
}

function skipLineComment(src, i) {
  while (i < src.length && src[i] !== '\n') i += 1;
  return i;
}

function skipBlockComment(src, i) {
  const end = src.indexOf('*/', i + 2);
  return end === -1 ? src.length : end + 2;
}

/** Skip a `...` template literal, honouring `${ ... }` nesting. */
function skipTemplate(src, i) {
  i += 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return i + 1;
    if (c === '$' && src[i + 1] === '{') { i = skipBalanced(src, i + 1, '{', '}'); continue; }
    i += 1;
  }
  return i;
}

function regexAllowedAt(src, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j -= 1;
  if (j < 0) return true;
  return RE_REGEX_ALLOWED_BEFORE.has(src[j]);
}

function skipRegexLiteral(src, i) {
  i += 1;
  let inClass = false;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) { i += 1; break; }
    else if (c === '\n') break;
    i += 1;
  }
  while (i < src.length && /[a-z]/.test(src[i])) i += 1;
  return i;
}

/** `i` points at `open`; returns the index just past the matching `close`. */
function skipBalanced(src, i, open, close) {
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'") { i = skipQuoted(src, i); continue; }
    if (c === '`') { i = skipTemplate(src, i); continue; }
    if (c === '/' && src[i + 1] === '/') { i = skipLineComment(src, i); continue; }
    if (c === '/' && src[i + 1] === '*') { i = skipBlockComment(src, i); continue; }
    if (c === '/' && regexAllowedAt(src, i)) { i = skipRegexLiteral(src, i); continue; }
    if (c === open) { depth += 1; i += 1; continue; }
    if (c === close) {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }
  return i;
}

/** Index of the first `needle` at depth 0 outside strings/comments, or -1. */
function topLevelIndexOf(body, needle) {
  const stack = [];
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '"' || c === "'") { i = skipQuoted(body, i); continue; }
    if (c === '`') { i = skipTemplate(body, i); continue; }
    if (c === '/' && body[i + 1] === '/') { i = skipLineComment(body, i); continue; }
    if (c === '/' && body[i + 1] === '*') { i = skipBlockComment(body, i); continue; }
    if (c === '/' && regexAllowedAt(body, i)) { i = skipRegexLiteral(body, i); continue; }
    if (c === '(' || c === '[' || c === '{') { stack.push(c); i += 1; continue; }
    if (c === ')' || c === ']' || c === '}') { stack.pop(); i += 1; continue; }
    if (stack.length === 0 && c === needle) return i;
    i += 1;
  }
  return -1;
}

/** Split `body` on top-level occurrences of `sep`. */
function topLevelSplit(body, sep) {
  const parts = [];
  const stack = [];
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '"' || c === "'") { i = skipQuoted(body, i); continue; }
    if (c === '`') { i = skipTemplate(body, i); continue; }
    if (c === '/' && body[i + 1] === '/') { i = skipLineComment(body, i); continue; }
    if (c === '/' && body[i + 1] === '*') { i = skipBlockComment(body, i); continue; }
    if (c === '/' && regexAllowedAt(body, i)) { i = skipRegexLiteral(body, i); continue; }
    if (c === '(' || c === '[' || c === '{') { stack.push(c); i += 1; continue; }
    if (c === ')' || c === ']' || c === '}') { stack.pop(); i += 1; continue; }
    if (stack.length === 0 && c === sep) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * Parse the body of an object literal into ordered entries:
 * { key, keyRaw, valueRaw, raw, start } with offsets into `body`.
 */
function parseObjectEntries(body) {
  const entries = [];
  for (const chunk of topLevelSplit(body, ',')) {
    if (chunk.trim().length === 0) continue;
    const at = body.indexOf(chunk);
    const colon = topLevelIndexOf(chunk, ':');
    if (colon === -1) {
      entries.push({ key: null, keyRaw: null, valueRaw: null, raw: chunk, start: at });
      continue;
    }
    const keyRaw = chunk.slice(0, colon).replace(/\/\/[^\n]*/g, '');
    entries.push({
      key: keyRaw.trim().replace(/^['"]|['"]$/g, ''),
      keyRaw,
      valueRaw: chunk.slice(colon + 1),
      raw: chunk,
      start: at,
    });
  }
  return entries;
}

module.exports = {
  RE_REGEX_ALLOWED_BEFORE,
  isIdentChar,
  skipQuoted,
  skipLineComment,
  skipBlockComment,
  skipTemplate,
  regexAllowedAt,
  skipRegexLiteral,
  skipBalanced,
  topLevelIndexOf,
  topLevelSplit,
  parseObjectEntries,
}
