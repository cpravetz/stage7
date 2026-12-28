/**
 * tsc only emits compiled `.ts` output, so hand-written runtime assets never
 * reach dist/. Two asset classes the runtime reads verbatim from dist/:
 *
 * 1. The CommonJS runtime at src/adk/shared/stage7-runtime.js (plus its auth
 *    prelude). Without the copy the deployed CodeExecutor finds no
 *    stage7-runtime.js, falls back to copying the TypeScript source verbatim,
 *    and every declarative skill loses its ctx.store / ctx.render / ctx.emit.
 *
 * 2. The Assistant folders' non-TypeScript files: assistant.json manifests
 *    (the blueprint loader refuses a folder without one), prompts/*.md (the
 *    system prompt) and knowledge/*.md (domain documents). Without the copy
 *    buildCatalog() throws per assistant ("assistant.json: missing") in every
 *    built deployment — tests never saw it because ts-jest runs from src,
 *    where the manifests exist. Downstream, Haux agent declarations degrade
 *    to zero agents and Haux renders no agent cards at all.
 *
 * Copy everything verbatim, preserving relative paths under dist/.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const copied = [];

function copyFile(rel) {
  const src = path.join(root, 'src', rel);
  const dest = path.join(root, 'dist', rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  copied.push(rel);
}

for (const asset of ['adk/shared/stage7-runtime.js', 'adk/shared/stage7-auth.js']) {
  if (!fs.existsSync(path.join(root, 'src', asset))) {
    console.warn(`copy-runtime-assets: missing source ${asset}`);
    continue;
  }
  copyFile(asset);
}

const assistantsSrc = path.join(root, 'src', 'assistants');
if (fs.existsSync(assistantsSrc)) {
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), path.join(rel, entry.name));
      } else if (!entry.name.endsWith('.ts')) {
        copyFile(path.join('assistants', rel, entry.name));
      }
    }
  };
  walk(assistantsSrc, '');
}

console.log(`copy-runtime-assets: ${copied.length} asset(s) -> dist`);
