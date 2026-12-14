'use strict';

const { unescapeTemplateBody } = require('./text');

// ---------------------------------------------------------------------------
// Module-level constants, used to resolve ${VAR} interpolations
// ---------------------------------------------------------------------------

function collectModuleConstants(text) {
  const constants = new Map();
  const re = /^[ \t]*(?:export[ \t]+)?const[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*=[ \t]*([^;]+);/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    let value = m[2].trim();
    const envOr = value.match(/^process\.env\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\|\|\s*([\s\S]+)$/);
    if (envOr) value = envOr[2].trim();
    const str = value.match(/^(['"])((?:\\.|(?!\1).)*)\1$/);
    if (str) constants.set(name, unescapeTemplateBody(str[2]));
    else if (/^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(value)) constants.set(name, value);
  }
  return constants;
}

module.exports = {
  collectModuleConstants,
}
