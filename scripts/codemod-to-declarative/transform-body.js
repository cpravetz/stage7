'use strict';

const { unescapeTemplateBody, trimBlankEdges, splitArgs, dedent } = require('./text');
const { hasReachableReturn, findResultObjectVar } = require('./body-analysis');
const { skipBalanced } = require('./scanner');

// ---------------------------------------------------------------------------
// sourceCode body -> handler body
// ---------------------------------------------------------------------------

function transformBody(rawSource, constants, notes, warnings) {
  let code = unescapeTemplateBody(rawSource);

  // Persistence env and store keys, read before anything is stripped.
  let persistenceEnv = null;
  const baseDirMatch = code.match(/const\s+baseDir\s*=\s*process\.env\.([A-Za-z_$][A-Za-z0-9_$]*)/);
  if (baseDirMatch) persistenceEnv = baseDirMatch[1];

  const storeKeys = new Map();
  const pathRe = /const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*path\.join\(\s*baseDir\s*,\s*['"]([^'"]+)['"]\s*\)\s*;/g;
  let m;
  while ((m = pathRe.exec(code)) !== null) {
    storeKeys.set(m[1], m[2].replace(/\.json$/, ''));
    notes.push("store key '" + storeKeys.get(m[1]) + "' (from " + m[1] + ')');
  }
  const keyOf = (name) => (storeKeys.has(name) ? storeKeys.get(name) : name);

  // (o) resolve ${VAR} against module-level constants
  code = code.replace(/\$\{([A-Za-z_$][A-Za-z0-9_$]*)\}/g, (whole, name) => {
    if (Object.prototype.hasOwnProperty.call(constants, name)) {
      notes.push('resolved ${' + name + '}');
      return constants.get(name);
    }
    return whole;
  });

  // (o2) resolve ${JSON.stringify(VAR)} interpolations
  code = code.replace(/\$\{JSON\.stringify\(([A-Za-z_$][A-Za-z0-9_$]*)\)\}/g, (whole, name) => {
    if (constants.has(name)) {
      notes.push('resolved ${JSON.stringify(' + name + ')}');
      return JSON.stringify(constants.get(name));
    }
    warnings.push('unresolved ${JSON.stringify(' + name + ')} — replace manually');
    return '/* unresolved interpolation: ' + whole + ' */';
  });

  // (b) input plumbing
  code = code.replace(/^[ \t]*const\s+input\s*=\s*__tool_input\s*\|\|\s*\{\}\s*;[ \t]*\n?/gm, () => {
    notes.push('dropped `const input = __tool_input || {}`');
    return '';
  });
  code = code.replace(/__tool_input/g, 'input');
  code = code.replace(/^[ \t]*const\s+input\s*=\s*typeof\s+input\s*!==\s*['"]undefined['"]\s*(?:&&\s*input\s*\?\s*input)?\s*:\s*\{\}\s*;[ \t]*\n?/gm, () => {
    notes.push('dropped typeof-input prologue');
    return '';
  });
  code = code.replace(/^[ \t]*const\s+input\s*=\s*typeof\s+input\s*!==\s*.undefined.\s*\?\s*input\s*:\s*\{\}\s*;[ \t]*\n?/gm, () => {
    notes.push("dropped typeof-input prologue");
    return "";
  });

  // (a) node builtins
  code = code.replace(/^[ \t]*const\s+(?:fs|path)\s*=\s*require\(['"](?:fs|path)['"]\);[ \t]*\n?/gm, () => {
    notes.push('dropped node builtin require');
    return '';
  });

  // (d) path vars, then (c) baseDir
  code = code.replace(/^[ \t]*const\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*path\.join\(\s*baseDir\s*,[^;]*\)\s*;[ \t]*\n?/gm, () => {
    notes.push('dropped baseDir path.join (ctx.store owns the directory)');
    return '';
  });
  code = code.replace(/^[ \t]*const\s+baseDir\s*=[^;]*;[ \t]*\n?/gm, () => {
    notes.push('dropped baseDir declaration' + (persistenceEnv ? ' (' + persistenceEnv + ')' : ''));
    return '';
  });

  // (e) mkdir shims
  code = code.replace(/^[ \t]*try\s*\{\s*fs\.mkdirSync\(\s*baseDir[\s\S]*?\}\s*catch\s*\([^)]*\)\s*\{\s*\}\s*;?[ \t]*\n?/gm, () => {
    notes.push('dropped mkdirSync try/catch');
    return '';
  });
  code = code.replace(/^[ \t]*fs\.mkdirSync\(\s*baseDir[^;]*\);[ \t]*\n?/gm, () => {
    notes.push('dropped mkdirSync call');
    return '';
  });

  // (f) store loads
  code = code.replace(
    /\b(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*fs\.existsSync\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\?\s*JSON\.parse\(\s*fs\.readFileSync\(\s*[^,]+,\s*'utf8'\s*\)\s*\)\s*:\s*([\s\S]*?);/g,
    (_all, decl, name, pathVar, dflt) => {
      notes.push("store load -> ctx.store.load('" + keyOf(pathVar) + "')");
      return decl + ' ' + name + " = ctx.store.load('" + keyOf(pathVar) + "', " + dflt.trim() + ');';
    },
  );
  code = code.replace(
    /if\s*\(([^;]*?)&&\s*fs\.existsSync\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\)\s*\{\s*try\s*\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*JSON\.parse\(\s*fs\.readFileSync\(\s*[^,]+,\s*'utf8'\s*\)\s*\)\s*;\s*\}\s*catch\s*\([^)]*\)\s*\{\s*\}\s*\}/g,
    (_all, cond, pathVar, target) => {
      notes.push("inline store load -> ctx.store.load('" + keyOf(pathVar) + "')");
      return target + ' = (' + cond.trim() + ") ? ctx.store.load('" + keyOf(pathVar) + "', []) : [];";
    },
  );
  // Handle: if (fs.existsSync(pathVar)) { try { target = JSON.parse(fs.readFileSync(pathVar, 'utf8')); } catch(e) { /* fall through to default */ } }
  code = code.replace(
    /if\s*\(\s*fs\.existsSync\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\)\s*\{\s*try\s*\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*JSON\.parse\(\s*fs\.readFileSync\(\s*\1\s*,\s*'utf8'\s*\)\s*\)\s*;\s*\}\s*catch\s*\([^)]*\)\s*\{\s*\}\s*\}/g,
    (_all, pathVar, target) => {
      notes.push("inline fs existsSync+read -> ctx.store.load('" + keyOf(pathVar) + "')");
      return target + " = ctx.store.load('" + keyOf(pathVar) + "', []);";
    },
  );
  // Handle: if (cond && fs.existsSync(pathVar)) { ... }
  code = code.replace(
    /if\s*\(([^;]*?)\s*&&\s*fs\.existsSync\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\)\s*\{\s*try\s*\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*JSON\.parse\(\s*fs\.readFileSync\(\s*\2\s*,\s*'utf8'\s*\)\s*\)\s*;\s*\}\s*catch\s*\([^)]*\)\s*\{\s*\}\s*\}/g,
    (_all, cond, pathVar, target) => {
      notes.push("conditional fs existsSync+read -> ctx.store.load('" + keyOf(pathVar) + "')");
      return target + " = (" + cond.trim() + ") ? ctx.store.load('" + keyOf(pathVar) + "', []) : [];";
    },
  );
  code = code.replace(/^[ \t]*function\s+loadJSON\s*\([\s\S]*?\}[ \t]*$/gm, () => {
    notes.push('dropped loadJSON helper');
    return '';
  });
  code = code.replace(/([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*loadJSON\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g, (_all, name, pathVar) => {
    notes.push("loadJSON -> ctx.store.load('" + keyOf(pathVar) + "')");
    return name + " = ctx.store.load('" + keyOf(pathVar) + "', [])";
  });
  // Also handle loadStore (same pattern, different name)
  code = code.replace(/^[ \t]*function\s+loadStore\s*\([\s\S]*?\}[ \t]*$/gm, () => {
    notes.push('dropped loadStore helper');
    return '';
  });
  code = code.replace(/([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*loadStore\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g, (_all, name, pathVar) => {
    notes.push("loadStore -> ctx.store.load('" + keyOf(pathVar) + "')");
    return name + " = ctx.store.load('" + keyOf(pathVar) + "', [])";
  });

  // (g) store saves
  code = code.replace(
    /fs\.writeFileSync\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*JSON\.stringify\(([\s\S]*?),\s*(?:null|undefined)\s*,\s*\d+\s*\)\s*(?:,\s*(?:'utf8'|\{[\s\S]*?\})\s*)?\)\s*;/g,
    (_all, pathVar, payload) => {
      notes.push("store save -> ctx.store.save('" + keyOf(pathVar) + "')");
      return "ctx.store.save('" + keyOf(pathVar) + "', " + payload.trim() + ');';
    },
  );

  // (h) storePath reporting
  code = code.replace(/(\.[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*)([A-Za-z_$][A-Za-z0-9_$]*)\s*;/g, (all, lhs, name) => (
    /storePath/i.test(lhs) && storeKeys.has(name)
      ? lhs + "ctx.store.getFilePath('" + keyOf(name) + "');"
      : all
  ));
  code = code.replace(/\bstorePath\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/g, (all, name) => (
    storeKeys.has(name) ? "storePath: ctx.store.getFilePath('" + keyOf(name) + "')" : all
  ));

  // (i) delegation probe, (j) delegation calls
  code = code.replace(
    /^[ \t]*const\s+executeTool\s*=\s*typeof\s+__execute_tool\s*===\s*'function'\s*\?\s*__execute_tool\s*:\s*null\s*;[ \t]*\n?/gm,
    () => { notes.push('dropped executeTool probe'); return ''; },
  );
  code = code.replace(/if\s*\(\s*!executeTool\s*\)/g, 'if (!ctx.delegate)');
  code = code.replace(/\bexecuteTool\s*\(/g, 'ctx.delegate(');
  code = code.replace(/typeof\s+__execute_tool\b/g, 'ctx.delegate');

  // (k) emit definition
  const emitDefRe = /function\s+emit\s*\(/g;
  let defMatch = emitDefRe.exec(code);
  while (defMatch) {
    const braceAt = code.indexOf('{', defMatch.index);
    const end = braceAt === -1 ? code.length : skipBalanced(code, braceAt, '{', '}');
    code = code.slice(0, defMatch.index) + code.slice(end);
    notes.push('dropped emit() definition');
    defMatch = emitDefRe.exec(code);
  }

  // (l) emit calls -> return payloads
  const emitCallRe = /\bemit\s*\(/g;
  let callMatch = emitCallRe.exec(code);
  while (callMatch) {
    const open = code.indexOf('(', callMatch.index);
    const close = skipBalanced(code, open, '(', ')');
    const args = splitArgs(code.slice(open + 1, close - 1));
    let tail = code.slice(close);
    const semi = tail.indexOf(';');
    if (semi !== -1) tail = tail.slice(semi + 1);
    const present = args.length >= 5 ? args[4] : '[]';
    const replacement =
      'return { success: ' + args[0] + ', status: ' + args[1] + ', data: ' + args[2] +
      ', error: ' + args[3] + ', present: ' + present + ' };';
    code = code.slice(0, callMatch.index) + replacement + tail;
    notes.push('emit() call -> return payload');
    emitCallRe.lastIndex = callMatch.index + replacement.length;
    callMatch = emitCallRe.exec(code);
  }

  // (n) IIFE wrapper: unwrap the trailing `(async () => { ... })();` and keep its
  // try/catch, which carries the skill's own error presentation.
  const iifeRe = /\(\s*async\s*(?:function\s*)?\([^)]*\)\s*=>\s*\{/g;
  let iifeMatch = iifeRe.exec(code);
  while (iifeMatch) {
    const open = code.indexOf('{', iifeMatch.index);
    const end = skipBalanced(code, open, '{', '}');
    const after = code.slice(end);
    const tail = after.match(/^\s*\)\s*\(\s*\)\s*;?/);
    if (tail && after.slice(tail[0].length).trim() === '') {
      code =
        code.slice(0, iifeMatch.index) +
        dedent(code.slice(open + 1, end - 1), 2) +
        after.slice(tail[0].length);
      notes.push('unwrapped async IIFE');
      break;
    }
    iifeMatch = iifeRe.exec(code);
  }

  // (m) console.log(JSON.stringify(...))
  const logRe = /console\.log\(\s*JSON\.stringify\(/g;
  let logMatch = logRe.exec(code);
  while (logMatch) {
    const open = code.indexOf('(', logMatch.index);
    const close = skipBalanced(code, open, '(', ')');
    let tail = code.slice(close);
    const semi = tail.indexOf(';');
    if (semi !== -1) tail = tail.slice(semi + 1);
    code = code.slice(0, logMatch.index) + tail;
    notes.push('dropped console.log(JSON.stringify(...))');
    logMatch = logRe.exec(code);
  }

  code = trimBlankEdges(code).replace(/[ \t]+$/gm, '');

  if (!hasReachableReturn(code)) {
    const resultVar = findResultObjectVar(code);
    if (resultVar) {
      code = code.replace(/\s*$/, '') + '\n\nreturn ' + resultVar + ';';
      notes.push('added implicit `return ' + resultVar + ';`');
    } else {
      warnings.push('no top-level return and no success payload object found; manual review required');
    }
  }

  const leftovers = ['__tool_input', '__execute_tool', 'baseDir', 'fs.', 'path.join', 'require('];
  if (/(?<![.\w$])storePath\b(?!\s*:)/.test(code)) leftovers.push('storePath');
  for (const leftover of leftovers) {
    if (code.includes(leftover)) warnings.push('leftover `' + leftover + '` in handler body');
  }

  return { body: code, persistenceEnv, storeKeys };
}

module.exports = {
  transformBody,
}
