const fs = require("fs");
const path = require("path");

const PARTS = [
  "01-core.js",
  "02-remote-store.js",
  "03-record-helpers.js",
  "04-port-helpers.js",
  "05-store-local.js",
  "06-store-migration.js",
  "07-store.js",
  "08-emit.js",
  "09-ports.js",
  "10-runtime-context.js",
];

const header = [
  "/**",
  " * GENERATED FILE - do not edit directly.",
  " *",
  " * Assembled from stage7-runtime-parts/ by this script. CodeExecutor copies",
  " * this single file verbatim into every JavaScript sandbox (skills load it",
  " * with require('./stage7-runtime')), so the parts must be concatenated into",
  " * one CommonJS module: they share this file's module scope and its mutable",
  " * run state. To change the runtime, edit a part file and re-run:",
  " *   node services/tool-executor/src/adk/shared/stage7-runtime-assemble.js",
  " *   node services/tool-executor/src/adk/shared/stage7-runtime-assemble.js --check",
  " */",
  "",
].join("\n");

function assemble() {
  const partsDir = path.join(__dirname, "stage7-runtime-parts");
  const body = PARTS.map(function (part) {
    const source = fs.readFileSync(path.join(partsDir, part), "utf8");
    return source
      .split("\n")
      .filter(function (line) {
        return !/^\/\* global /.test(line);
      })
      .join("\n")
      .replace(/\s+$/, "");
  }).join("\n\n");
  return header + body + "\n";
}

const dest = path.join(__dirname, "stage7-runtime.js");
const assembled = assemble();

if (process.argv.includes("--check")) {
  const current = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : "";
  if (current !== assembled) {
    console.error(
      "stage7-runtime.js is out of sync with stage7-runtime-parts/; re-run the assembler.",
    );
    process.exit(1);
  }
  console.log("stage7-runtime.js is in sync with stage7-runtime-parts/");
} else {
  fs.writeFileSync(dest, assembled, "utf8");
  console.log("assembled stage7-runtime.js from " + PARTS.length + " parts");
}
