/**
 * Boot-time / run-time persistence check (OD-25 D3), exercised through the
 * real CodeExecutor env-injection path: a writable root passes the probe and
 * the run succeeds; an unwritable root fails the run loudly with the path
 * and the env var to set, instead of letting every store write silently
 * succeed while persisting nothing.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { CodeExecutor } from '../executors/CodeExecutor';

const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;

afterEach(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
});

describe('CodeExecutor persistence-root check', () => {
  const executor = new CodeExecutor();

  it('runs the skill when the resolved root is writable (probe passes)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-boot-ok-'));
    process.env.ASSISTANT_HOME = root;
    const result = await executor.execute({
      language: 'javascript',
      code: 'console.log("home=" + process.env.ASSISTANT_HOME);',
      persistenceEnvVar: 'ASSISTANT_HOME',
    });
    expect(result.success).toBe(true);
    expect(result.output).toContain(`home=${root}`);
  }, 30000);

  it('injects the native default when no env var is set', async () => {
    delete process.env.ASSISTANT_HOME;
    const result = await executor.execute({
      language: 'javascript',
      code: 'console.log("home=" + process.env.ASSISTANT_HOME);',
      persistenceEnvVar: 'ASSISTANT_HOME',
    });
    expect(result.success).toBe(true);
    // The old host fallback was /var/data/stage7/assistant_home (unmounted,
    // unwritable outside Docker); the shared rule resolves the native default.
    expect(result.output).not.toContain('/var/data/stage7');
  }, 30000);

  it('fails the run loudly when the root is unwritable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-boot-bad-'));
    const root = path.join(dir, 'readonly');
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o555);
    process.env.ASSISTANT_HOME = root;
    try {
      const result = await executor.execute({
        language: 'javascript',
        code: 'console.log("this must not run");',
        persistenceEnvVar: 'ASSISTANT_HOME',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('not writable');
      expect(result.error).toContain(root);
      expect(result.error).toContain('ASSISTANT_HOME');
    } finally {
      fs.chmodSync(root, 0o755);
    }
  }, 30000);

  it('fails the run loudly for a skill-specific persistenceEnvVar root', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-boot-bad-domain-'));
    const root = path.join(dir, 'readonly');
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o555);
    process.env.CAREER_HOME = root;
    delete process.env.ASSISTANT_HOME;
    try {
      const result = await executor.execute({
        language: 'javascript',
        code: 'console.log("this must not run");',
        persistenceEnvVar: 'CAREER_HOME',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Set CAREER_HOME');
    } finally {
      fs.chmodSync(root, 0o755);
    }
  }, 30000);
});
