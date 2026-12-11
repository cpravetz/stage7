/**
 * Documentation lint (OD-35 D11): checks the docs/ADK tree the same way
 * `validate.ts` checks blueprints, so a doc that drifts from the code fails
 * `adk:validate` instead of waiting for a reader to notice.
 *
 * Three rules:
 *   a) every relative markdown link in a non-archive doc resolves to a file;
 *   b) forbidden legacy identifiers do not appear outside `archive/`
 *      (`isSecret` as guidance, `sourceCollection`, `annotateStages`,
 *      backticked `stages`, and references to the archived design spec);
 *   c) assistant-list drift — re-exported from the D2 rule in `validate.ts`
 *      so `cli.ts` reports docs and catalog findings in one run.
 *
 * `archive/` is exempt from both (a) and (b): it exists to hold superseded
 * material, and its links and vocabulary are historical record.
 */

import fs from 'fs';
import path from 'path';

/** The relative docs/ADK directory the lint scans (excludes `archive/` itself for rules a/b). */
export function docsAdkRoot(): string {
  // cli.ts lives at <repo>/services/tool-executor/{src,dist}/adk/ — four levels
  // up is the repository root from either tree.
  return path.resolve(__dirname, '..', '..', '..', '..', 'docs', 'ADK');
}

export type DocFindingSeverity = 'error' | 'warning';

export interface DocFinding {
  /** Doc-relative file the finding belongs to, e.g. `USER_GUIDE.md`. */
  file: string;
  message: string;
  severity: DocFindingSeverity;
}

const FORBIDDEN_IDENTIFIERS: ReadonlyArray<{ token: string; why: string }> = [
  {
    token: 'isSecret',
    why: 'deprecated validator alias — document `x-stage7-secret` or `sensitive`+`format:"password"` as canonical',
  },
  {
    token: 'sourceCollection',
    why: 'legacy v7 identifier — collection-referencing inputs are declared on the input schema, not a source block',
  },
  {
    token: 'annotateStages',
    why: 'legacy v7 stages API — the ADK has no stages to annotate',
  },
  {
    token: '`stages`',
    why: 'legacy v7 workflow stages — an assistant is a flat set of Skills',
  },
  {
    token: 'assistants_design_0922_v9.md',
    why: 'superseded design spec — archived under docs/archive/; cite ADK_OVERVIEW.md instead',
  },
];

/** A relative markdown link target: `[text](path)` — images, anchors and bare URLs excluded. */
const RELATIVE_LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;

function stripAnchor(target: string): string {
  return target.split('#')[0];
}

function isRelativeMarkdownTarget(target: string): boolean {
  if (target.length === 0) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return false; // http:, mailto:, etc.
  if (target.startsWith('#')) return false; // in-page anchor
  if (!target.toLowerCase().endsWith('.md')) return false;
  return true;
}

function markdownFilesUnder(root: string, baseDir: string): string[] {
  const found: string[] = [];
  if (!fs.existsSync(root)) return found;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...markdownFilesUnder(absolute, baseDir));
    } else if (entry.name.toLowerCase().endsWith('.md')) {
      found.push(absolute);
    }
  }
  void baseDir;
  return found.sort();
}

function relativeToDocRoot(absolute: string, docRoot: string): string {
  return path.relative(docRoot, absolute).split(path.sep).join('/');
}

/**
 * Rule (a): every relative `.md` link in every doc under `docRoot` (including
 * `archive/`) must resolve to an existing file. Broken links fail wherever
 * they live — an archive that links to nothing helps nobody.
 */
export function docLinkFindings(docRoot: string): DocFinding[] {
  const findings: DocFinding[] = [];
  for (const file of markdownFilesUnder(docRoot, docRoot)) {
    const text = fs.readFileSync(file, 'utf8');
    const relFile = relativeToDocRoot(file, docRoot);
    for (const match of text.matchAll(RELATIVE_LINK)) {
      const rawTarget = match[1];
      if (!isRelativeMarkdownTarget(rawTarget)) continue;
      // Angle-bracket and percent-encoded targets are unescaped the way most
      // markdown renderers do; resolve the literal path forms we actually use.
      const target = rawTarget.replace(/^<|>$/g, '');
      const resolved = path.resolve(path.dirname(file), stripAnchor(decodeURIComponent(target)));
      if (!fs.existsSync(resolved)) {
        findings.push({
          file: relFile,
          message: `broken relative link: (${rawTarget}) — resolves to ${path.relative(docRoot, resolved) || '.'}`,
          severity: 'error',
        });
      }
    }
  }
  return findings;
}

/**
 * Rule (b): forbidden identifiers may appear only under `archive/`, whose
 * contents are historical record. Every other doc in the tree is canonical.
 */
export function forbiddenIdentifierFindings(docRoot: string): DocFinding[] {
  const findings: DocFinding[] = [];
  for (const file of markdownFilesUnder(docRoot, docRoot)) {
    const relFile = relativeToDocRoot(file, docRoot);
    if (relFile.startsWith('archive/')) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const { token, why } of FORBIDDEN_IDENTIFIERS) {
      let from = 0;
      for (;;) {
        const at = text.indexOf(token, from);
        if (at === -1) break;
        const line = text.slice(0, at).split('\n').length;
        // A line that states the rule — a deprecation note, or the lint's own
        // banner naming what fails — is documenting, not breaking. The window
        // spans the token's line and the next so a wrapped sentence still reads
        // as the rule statement it is.
        const lineStart = text.lastIndexOf('\n', at) + 1;
        const lineEnd = text.indexOf('\n', at);
        const nextEnd = text.indexOf('\n', lineEnd === -1 ? at : lineEnd + 1);
        const window = text.slice(lineStart, nextEnd === -1 ? undefined : nextEnd);
        if (/deprecated|forbidden identifier|legacy identifier/i.test(window)) {
          from = at + token.length;
          continue;
        }
        findings.push({
          file: relFile,
          message: `line ${line}: forbidden identifier \`${token}\` — ${why}`,
          severity: 'error',
        });
        from = at + token.length;
      }
    }
  }
  return findings;
}

/**
 * The doc half of `adk:validate`: rules (a) and (b) over the real docs/ADK
 * tree. Rule (c), assistant-list drift, is `assistantDiscoveryFindings` from
 * `validate.ts` and is reported by `cli.ts` alongside these.
 */
export function docLintFindings(docRoot: string = docsAdkRoot()): DocFinding[] {
  if (!fs.existsSync(docRoot)) {
    return [{ file: '.', message: `docs/ADK tree not found at ${docRoot}`, severity: 'error' }];
  }
  return [...docLinkFindings(docRoot), ...forbiddenIdentifierFindings(docRoot)];
}

export function formatDocFindings(findings: DocFinding[]): string {
  if (findings.length === 0) return '';
  const lines = ['ADK documentation findings:', ''];
  for (const finding of findings) {
    lines.push(`  [${finding.severity}] ${finding.file}: ${finding.message}`);
  }
  lines.push('');
  return lines.join('\n');
}
