import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { readAuthPreludeSource } from '../src/executors/CodeExecutor';

/**
 * Packaging regression guard: tsc does not emit the hand-written CommonJS
 * assets stage7-auth.js and stage7-runtime.js, so dist/adk/shared/ only gets
 * them via scripts/copy-runtime-assets.js (package.json build) — and the
 * tool-executor image only gets them if its dockerfile runs that script. When
 * it did not, the deployed container logged ENOENT for
 * dist/adk/shared/stage7-auth.js and every code tool's auth resolution failed
 * permanently.
 */
const PKG_ROOT = path.resolve(__dirname, '..');
const ASSETS = ['adk/shared/stage7-auth.js', 'adk/shared/stage7-runtime.js'];

describe('runtime asset packaging', () => {
  it('copy-runtime-assets.js copies both CommonJS assets verbatim into dist/adk/shared', () => {
    execFileSync('node', ['scripts/copy-runtime-assets.js'], { cwd: PKG_ROOT });

    for (const asset of ASSETS) {
      const src = path.join(PKG_ROOT, 'src', asset);
      const dest = path.join(PKG_ROOT, 'dist', asset);
      expect(fs.existsSync(dest)).toBe(true);
      expect(fs.readFileSync(dest, 'utf8')).toBe(fs.readFileSync(src, 'utf8'));
    }
  });

  it('leaves the assets at the path the compiled CodeExecutor reads in the image', () => {
    // In the container, dist/executors/CodeExecutor.js resolves
    // ../adk/shared/stage7-auth.js — i.e. dist/adk/shared/stage7-auth.js.
    execFileSync('node', ['scripts/copy-runtime-assets.js'], { cwd: PKG_ROOT });

    const packagedAuth = path.join(PKG_ROOT, 'dist', 'adk', 'shared', 'stage7-auth.js');
    expect(fs.existsSync(packagedAuth)).toBe(true);
    expect(fs.readFileSync(packagedAuth, 'utf8')).toContain('__resolveAuth');
  });

  it('readAuthPreludeSource returns the sandbox auth module when the asset is present', () => {
    const source = readAuthPreludeSource();
    expect(source).not.toBe('');
    expect(source).toContain('__resolveAuth');
  });

  it('the dockerfile packages the asset-copy step into the image', () => {
    const dockerfile = fs.readFileSync(path.join(PKG_ROOT, 'dockerfile'), 'utf8');

    // scripts/ must reach the build context so the copy script can run there.
    expect(dockerfile).toMatch(/COPY\s+services\/tool-executor\/scripts\b/);

    // And the copy must run after tool-executor's tsc, or tsc's fresh dist
    // (rm -rf dist && npx tsc) would ship without the assets.
    const tscStep = dockerfile.indexOf('npx tsc');
    const copyStep = dockerfile.indexOf('node scripts/copy-runtime-assets.js');
    expect(tscStep).toBeGreaterThanOrEqual(0);
    expect(copyStep).toBeGreaterThan(tscStep);
  });
});
