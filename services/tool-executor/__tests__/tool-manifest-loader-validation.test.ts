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
      expect((err as Error).message).toContain('jira, confluence, slack');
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

  // ---------------------------------------------------------------------------
  // Folder-carries-code: source inlining, language derivation, contract validation
  // ---------------------------------------------------------------------------

  const codeManifest = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'codeprobe',
    name: 'Code Probe',
    description: 'probe folder code tool',
    type: 'code',
    manifest: { codeFile: 'impl.js', ...extra },
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {},
    isSkill: false,
  });

  it('a folder code tool loads with its source inlined and language derived', () => {
    writeManifest('codeprobe', codeManifest());
    fs.writeFileSync(path.join(root, 'codeprobe', 'impl.js'), 'module.exports = 1;');

    const loaded = new ToolManifestLoader([root]).loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tool.manifest.language).toBe('javascript');
    expect(loaded[0].tool.manifest.sourceCode).toBe('module.exports = 1;');
    expect(loaded[0].tool.manifest.codeFile).toContain('impl.js');
  });

  it('a python folder file derives the python language', () => {
    writeManifest('codeprobe', codeManifest({ codeFile: 'impl.py' }));
    fs.writeFileSync(path.join(root, 'codeprobe', 'impl.py'), 'print(1)\n');

    const loaded = new ToolManifestLoader([root]).loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tool.manifest.language).toBe('python');
  });

  it('a declared language the file extension contradicts is not silently overridden', () => {
    // The manifest says python but the file is .js — the extension wins, so the
    // sandbox runs the source with the interpreter that can actually parse it.
    writeManifest('codeprobe', codeManifest({ language: 'python' }));
    fs.writeFileSync(path.join(root, 'codeprobe', 'impl.js'), 'module.exports = 1;');

    const loaded = new ToolManifestLoader([root]).loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tool.manifest.language).toBe('javascript');
  });

  it('a code file with an unsupported extension fails at load', () => {
    writeManifest('codeprobe', codeManifest({ codeFile: 'impl.rb' }));
    fs.writeFileSync(path.join(root, 'codeprobe', 'impl.rb'), 'puts 1');

    expect(() => new ToolManifestLoader([root]).loadAll()).toThrow(ToolManifestValidationError);
    try {
      new ToolManifestLoader([root]).loadAll();
    } catch (err) {
      expect((err as Error).message).toContain('unsupported extension');
    }
  });

  it('an empty code file fails at load', () => {
    writeManifest('codeprobe', codeManifest());
    fs.writeFileSync(path.join(root, 'codeprobe', 'impl.js'), '   \n');

    expect(() => new ToolManifestLoader([root]).loadAll()).toThrow(/empty/);
  });

  it('a malformed testContract fails at load with the schema issues', () => {
    writeManifest('codeprobe', codeManifest({
      testContract: { description: 'bad', cases: 'not-an-array' },
    }));
    fs.writeFileSync(path.join(root, 'codeprobe', 'impl.js'), 'module.exports = 1;');

    expect(() => new ToolManifestLoader([root]).loadAll()).toThrow(/testContract failed validation/);
  });

  it('a well-formed testContract passes load and is preserved', () => {
    const testContract = {
      description: 'deterministic probe contract',
      cases: [{
        name: 'echoes input',
        input: { v: 1 },
        expectedOutput: { v: 1 },
      }],
    };
    writeManifest('codeprobe', codeManifest({ testContract }));
    fs.writeFileSync(path.join(root, 'codeprobe', 'impl.js'), 'module.exports = 1;');

    const loaded = new ToolManifestLoader([root]).loadAll();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].tool.manifest.testContract).toEqual(testContract);
  });
});
