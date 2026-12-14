'use strict';

const { isIdentChar, skipQuoted, skipTemplate, skipLineComment, skipBlockComment, skipRegexLiteral, regexAllowedAt, skipBalanced } = require('./scanner');

const CONTROL_KEYWORDS = ['if', 'for', 'while', 'switch', 'catch', 'try', 'else', 'do', 'finally', 'function'];

function matchingOpenParenBackward(src, closeIdx) {
  let depth = 0;
  let i = closeIdx;
  while (i >= 0) {
    const c = src[i];
    if (c === ')') depth += 1;
    else if (c === '(') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i -= 1;
  }
  return -1;
}

/** 'block' (statement body), 'function' (callable body) or 'object'. */
function classifyBrace(src, braceIdx) {
  let j = braceIdx - 1;
  while (j >= 0 && /\s/.test(src[j])) j -= 1;
  if (j < 0) return 'object';
  const before = src.slice(0, j + 1);
  const trailingWord = (before.match(/([A-Za-z_$][A-Za-z0-9_$]*)$/) || ['', ''])[1];
  if (CONTROL_KEYWORDS.indexOf(trailingWord) !== -1 && !/\bfunction$/.test(before)) return 'block';
  if (/=>$/.test(before)) return 'function';
  if (/\bfunction\b[\w$]*$/.test(before)) return 'function';
  if (before[before.length - 1] === ')') {
    const open = matchingOpenParenBackward(src, j);
    if (open !== -1) {
      const word = (src.slice(0, open).match(/([A-Za-z_$][A-Za-z0-9_$]*)$/) || ['', ''])[1];
      if (CONTROL_KEYWORDS.indexOf(word) !== -1) return 'block';
    }
    return 'function';
  }
  return 'object';
}

/**
 * True when the body already returns a payload from its own top level, counting
 * returns inside a top-level try/catch but not returns nested in a helper.
 */
function hasReachableReturn(code) {
  const stack = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (c === '"' || c === "'") { i = skipQuoted(code, i); continue; }
    if (c === '`') { i = skipTemplate(code, i); continue; }
    if (c === '/' && code[i + 1] === '/') { i = skipLineComment(code, i); continue; }
    if (c === '/' && code[i + 1] === '*') { i = skipBlockComment(code, i); continue; }
    if (c === '/' && regexAllowedAt(code, i)) { i = skipRegexLiteral(code, i); continue; }
    // Delimiters nest properly in valid JS, so every closer matches the top of
    // the stack -- including a `)` that closes a paren whose argument list
    // contained an object literal.
    if (c === '(' || c === '[' || c === '{') {
      stack.push(c === '{' ? classifyBrace(code, i) : 'group');
      i += 1;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') { stack.pop(); i += 1; continue; }
    if (
      code.startsWith('return', i) &&
      !isIdentChar(code[i - 1]) &&
      !isIdentChar(code[i + 6]) &&
      stack.indexOf('function') === -1
    ) {
      return true;
    }
    i += 1;
  }
  return false;
}

/** Name of the last `const X = { ... success: ... }` payload object. */
function findResultObjectVar(code) {
  const re = /const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\{/g;
  let found = null;
  let m;
  while ((m = re.exec(code)) !== null) {
    const braceAt = code.indexOf('{', m.index);
    const end = skipBalanced(code, braceAt, '{', '}');
    if (/(^|[,{]\s*)success\s*:/.test(code.slice(braceAt, end))) found = m[1];
    re.lastIndex = end;
  }
  return found;
}

module.exports = {
  CONTROL_KEYWORDS,
  matchingOpenParenBackward,
  classifyBrace,
  hasReachableReturn,
  findResultObjectVar,
}
