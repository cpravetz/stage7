'use strict';

const { skipTemplate } = require('./scanner');

// ---------------------------------------------------------------------------
// sourceCode extraction
// ---------------------------------------------------------------------------

function extractSourceCode(fileText, valueRaw) {
  const raw = valueRaw.trim();
  let templateStart;
  let variableName = null;
  if (raw.startsWith('`')) {
    templateStart = fileText.indexOf(raw, fileText.indexOf(valueRaw));
    if (templateStart === -1) return null;
  } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw)) {
    const re = new RegExp('(?:export\\s+)?const\\s+' + raw + '\\s*=\\s*`');
    const m = re.exec(fileText);
    if (!m) return null;
    templateStart = m.index + m[0].length - 1;
    variableName = raw;
  } else {
    return null;
  }
  const end = skipTemplate(fileText, templateStart);
  return { content: fileText.slice(templateStart + 1, end - 1), variableName };
}

module.exports = {
  extractSourceCode,
}
