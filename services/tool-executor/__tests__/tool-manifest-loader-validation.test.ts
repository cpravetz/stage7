import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  ToolManifestLoader,
  ToolManifestValidationError,
} from '../src/services/ToolManifestLoader';

/**
 * Load-time executor validation: a manifest that cannot bind in-process fails
 * at boot with a named error instead of skipping silently and breaking at
 * execution time (the fresh-checkout failure mode the shims had).
 */
describe('ToolManifestLoader executor validation', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-loader-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeManifest(folderId: string, manifest: Record<string, unknown>): string {
    const folder = path.join(root, folderId);
    fs.mkdirSync(folder, { recursive: true });
    const manifestPath = path.join(folder, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    return folder;
  }

  const nativeManifest = (executor: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'probe',
    name: 'Probe',
    description: 'probe tool',
    type: 'native',
    manifest: { executor, ...extra },
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {},
    isSkill: false,
  });

  it('a manifest naming an unknown executor key fails at load with a named error', () => {
    writeManifest('probe', nativeManifest('no_such_executor'));

    expect(() => new ToolManifestLoader([root]).loadAll()).toThrow(ToolManifestValidationError);
    try {
      new ToolManifestLoader([root]).loadAll();
    } catch (err) {
      expect((err as Error).name).toBe('ToolManifestValidationError');
      expect((err as Error).message).toContain('no_such_executor');
      expect((err as Error).message).toContain('not a resolvable native executor key');
    }
  });

  it('a native manifest with no executor key fails at load', () => {
    writeManifest('probe', nativeManifest(undefined));

    expect(() => new ToolManifestLoader([root]).loadAll()).toThrow(ToolManifestValidationError);
  });

  it('a vendor manifest naming an unserved vendor fails at load', () => {
    writeManifest('probe', nativeManifest('vendor', { vendor: 'notion' }));

    expect(() => new ToolManifestLoader([root]).loadAll()).toThrow(ToolManifestValidationError);
    try {
      new ToolManifestLoader([root]).loadAll();
    } catch (err) {
      expect((err as Error).message).toContain('jira, confluence, slack, github');
    }
  });

  it('a native manifest with a resolvable executor and no codeFile loads and binds', () => {
    writeManifest('probe', nativeManifest('math'));

    const loaded = new ToolManifestLoader([root]).loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tool.manifest.executor).toBe('math');
    expect(loaded[0].tool.manifest.codeFile).toBeUndefined();
    expect(loaded[0].codeFile).toBeUndefined();
  });

  it('a folder-hosted code tool still requires its declared code file', () => {
    writeManifest('probe', {
      id: 'probe',
      name: 'Probe',
      description: 'probe tool',
      type: 'code',
      manifest: { language: 'javascript', codeFile: 'impl.js' },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {},
      isSkill: false,
    });

    // Declared but missing → skipped with a warning, not a validation throw.
    expect(new ToolManifestLoader([root]).loadAll()).toEqual([]);

    fs.writeFileSync(path.join(root, 'probe', 'impl.js'), 'module.exports = {};');
    const loaded = new ToolManifestLoader([root]).loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tool.manifest.codeFile).toBe(path.join(root, 'probe', 'impl.js'));
  });

  it('a structural problem (missing manifest.json) stays a skip, not a boot failure', () => {
    fs.mkdirSync(path.join(root, 'empty_folder'), { recursive: true });
    writeManifest('probe', nativeManifest('math'));

    const loaded = new ToolManifestLoader([root]).loadAll();
    expect(loaded.map((l) => l.tool.id)).toEqual(['probe']);
  });

  it('validation errors propagate out of loadAll so boot fails loudly', () => {
    writeManifest('broken', nativeManifest('no_such_executor'));
    writeManifest('valid', nativeManifest('math'));

    expect(() => new ToolManifestLoader([root]).loadAll()).toThrow(/broken/);
  });
});
