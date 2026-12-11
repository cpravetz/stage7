/**
 * Doc-lint tests (OD-35 D11). Each failure mode of `docLintFindings` is driven
 * against a fixture docs tree, plus the clean pass, so a regression in the
 * lint fails here instead of surfacing as a surprise CI break on a real doc.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  docLintFindings,
  docLinkFindings,
  forbiddenIdentifierFindings,
} from '../src/adk/doc-lint';

function makeDocsTree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-doc-lint-'));
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return root;
}

describe('doc-lint', () => {
  let roots: string[] = [];
  afterEach(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    roots = [];
  });

  function tree(files: Record<string, string>): string {
    const root = makeDocsTree(files);
    roots.push(root);
    return root;
  }

  describe('rule (a): relative markdown links resolve', () => {
    it('passes a clean tree where every relative link resolves', () => {
      const root = tree({
        'README.md': 'Start at [the guide](./GUIDE.md) or [the overview](./OVERVIEW.md).',
        'GUIDE.md': 'Back to [README](README.md#entry-point).',
        'OVERVIEW.md': '# Overview\n',
      });
      expect(docLinkFindings(root)).toEqual([]);
    });

    it('fails a broken relative link', () => {
      const root = tree({
        'README.md': 'See [missing](./MISSING.md) for details.',
      });
      const findings = docLinkFindings(root);
      expect(findings).toHaveLength(1);
      expect(findings[0].severity).toBe('error');
      expect(findings[0].message).toContain('MISSING.md');
    });

    it('ignores web URLs, in-page anchors, and non-markdown targets', () => {
      const root = tree({
        'README.md': [
          'Site: [stage7](https://example.com/stage7).',
          'Anchor: [jump](#entry-point).',
          'Image: ![logo](./logo.png).',
        ].join('\n'),
      });
      expect(docLinkFindings(root)).toEqual([]);
    });

    it('resolves anchors on a real file without flagging the file', () => {
      const root = tree({
        'README.md': 'Read [the contract](./GUIDE.md#the-contract).',
        'GUIDE.md': '# The contract\n',
      });
      expect(docLinkFindings(root)).toEqual([]);
    });
  });

  describe('rule (b): forbidden identifiers stay out of canonical docs', () => {
    it('passes a clean canonical doc', () => {
      const root = tree({
        'TOOL_DEVELOPMENT_AND_HOST_API.md':
          'Mark credential properties `x-stage7-secret` or `sensitive`+`format:"password"`.',
      });
      expect(forbiddenIdentifierFindings(root)).toEqual([]);
    });

    it('flags each forbidden identifier', () => {
      const root = tree({
        'GUIDE.md': [
          'Set isSecret on the property.',
          'Move it to sourceCollection.',
          'Call annotateStages first.',
          'Wire the `stages` list.',
          'Read assistants_design_0922_v9.md for background.',
        ].join('\n'),
      });
      const findings = forbiddenIdentifierFindings(root);
      const messages = findings.map((f) => f.message).join('\n');
      expect(findings).toHaveLength(5);
      for (const token of ['isSecret', 'sourceCollection', 'annotateStages', '`stages`', 'assistants_design_0922_v9.md']) {
        expect(messages).toContain(token);
      }
      expect(findings.every((f) => f.severity === 'error')).toBe(true);
    });

    it('allows forbidden identifiers inside archive/', () => {
      const root = tree({
        'archive/ADK Walkthrough.md':
          'Historical: per assistants_design_0922_v9.md, set isSecret on stages via sourceCollection and annotateStages.',
      });
      expect(forbiddenIdentifierFindings(root)).toEqual([]);
    });

    it('allows the deprecation note to name isSecret', () => {
      const root = tree({
        'SECRET_FLAGS.md':
          'The legacy isSecret marker is a deprecated alias; it does not route a value to Vault.',
      });
      expect(forbiddenIdentifierFindings(root)).toEqual([]);
    });

    it('allows a rule-stating line to name any forbidden token', () => {
      const root = tree({
        'README.md':
          'The lint fails on legacy identifiers (sourceCollection, annotateStages) outside archive/.',
      });
      expect(forbiddenIdentifierFindings(root)).toEqual([]);
    });

    it('still flags isSecret guidance that does not say deprecated', () => {
      const root = tree({
        'GUIDE.md': 'Set isSecret: true on the property to store the value in Vault.',
      });
      const findings = forbiddenIdentifierFindings(root);
      expect(findings).toHaveLength(1);
      expect(findings[0].message).toContain('isSecret');
    });

    it('allows a wrapped deprecation note whose alias line lacks the word itself', () => {
      const root = tree({
        'OVERVIEW.md': [
          '* A configuration property whose value is a secret is routed to Vault. The canonical',
          '  flags are `x-stage7-secret: true`; the legacy `isSecret` marker is a',
          '  deprecated validator alias and does not itself route the value.',
        ].join('\n'),
      });
      expect(forbiddenIdentifierFindings(root)).toEqual([]);
    });
  });

  describe('combined run', () => {
    it('returns a clean pass on a compliant tree', () => {
      const root = tree({
        'README.md': 'Entry point linking [the user guide](./USER_GUIDE.md).',
        'USER_GUIDE.md': 'The canonical flag is `x-stage7-secret`.',
      });
      expect(docLintFindings(root)).toEqual([]);
    });

    it('collects link and identifier findings in one pass', () => {
      const root = tree({
        'README.md': 'Broken [link](./GONE.md) plus a [sourceCollection](./OK.md) mention.',
        'OK.md': 'Present.\n',
      });
      const findings = docLintFindings(root);
      expect(findings).toHaveLength(2);
    });

    it('errors when the doc root itself is missing', () => {
      const missing = path.join(os.tmpdir(), `adk-doc-lint-absent-${Date.now()}`);
      const findings = docLintFindings(missing);
      expect(findings).toHaveLength(1);
      expect(findings[0].severity).toBe('error');
      expect(findings[0].message).toContain('not found');
    });
  });
});
