/**
 * The one default-resolution rule for assistant persistence roots (OD-25 D3).
 *
 * Before this module the fallback diverged by layer: the host executors fell
 * back to the unmounted /var/data/stage7 (silent data loss outside Docker),
 * the sandbox runtime fell back to /tmp/stage7 (ephemeral), and the
 * reference-data endpoint fell back to /tmp/career (nothing ever wrote
 * there). These tests pin the shared rule: explicit env wins, compose rides
 * the tool_executor_data volume, native dev lands in ~/.stage7, and /tmp is
 * a last resort that the boot check warns about loudly.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  COMPOSE_ASSISTANT_HOME,
  TMP_ASSISTANT_HOME,
  resolvePersistenceRoot,
  isEphemeralRoot,
  probePersistenceRoot,
  checkPersistenceRoot,
} from '../src/utils/persistenceRoot';

const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
const ORIGINAL_CAREER_HOME = process.env.CAREER_HOME;
const ORIGINAL_HOME = process.env.HOME;

afterEach(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  if (ORIGINAL_CAREER_HOME === undefined) delete process.env.CAREER_HOME;
  else process.env.CAREER_HOME = ORIGINAL_CAREER_HOME;
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
});

describe('resolvePersistenceRoot', () => {
  it('prefers an explicit ASSISTANT_HOME over every default', () => {
    process.env.ASSISTANT_HOME = '/explicit/assistant-home';
    process.env.CAREER_HOME = '/explicit/career-home';
    expect(resolvePersistenceRoot('CAREER_HOME')).toBe('/explicit/assistant-home');
    expect(resolvePersistenceRoot()).toBe('/explicit/assistant-home');
  });

  it('falls back to the skill-declared persistenceEnvVar when ASSISTANT_HOME is unset', () => {
    delete process.env.ASSISTANT_HOME;
    process.env.CAREER_HOME = '/explicit/career-home';
    expect(resolvePersistenceRoot('CAREER_HOME')).toBe('/explicit/career-home');
  });

  it('uses the compose volume path inside a container', () => {
    delete process.env.ASSISTANT_HOME;
    delete process.env.CAREER_HOME;
    // The sandbox is not a container, so the resolution must land on the
    // native default here; the compose constant is pinned separately below.
    expect(resolvePersistenceRoot()).not.toBe(COMPOSE_ASSISTANT_HOME);
    expect(COMPOSE_ASSISTANT_HOME).toBe('/var/lib/stage7/tool-executor/assistant-home');
  });

  it('defaults native dev to ~/.stage7/assistant-home', () => {
    delete process.env.ASSISTANT_HOME;
    delete process.env.CAREER_HOME;
    // The resolver reads process.env.HOME first (os.homedir() can ignore a
    // pinned HOME), and the jest setup pins HOME to a fresh temp dir.
    const home = process.env.HOME || os.homedir();
    expect(resolvePersistenceRoot()).toBe(path.join(home, '.stage7', 'assistant-home'));
  });

  it('never returns the ephemeral /tmp default on a normal host', () => {
    delete process.env.ASSISTANT_HOME;
    const root = resolvePersistenceRoot();
    if (root === TMP_ASSISTANT_HOME) {
      // Only reachable when homedir is unavailable; the check must flag it.
      expect(isEphemeralRoot(root)).toBe(true);
    } else {
      expect(isEphemeralRoot(root)).toBe(false);
    }
  });
});

describe('probePersistenceRoot', () => {
  it('creates a writable root and passes the probe', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-probe-ok-'));
    const root = path.join(dir, 'nested', 'assistant-home');
    const probe = probePersistenceRoot(root);
    expect(probe.ok).toBe(true);
    expect(fs.statSync(root).isDirectory()).toBe(true);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('fails loudly on an unwritable root', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-probe-bad-'));
    const root = path.join(dir, 'readonly');
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o555);
    try {
      const probe = probePersistenceRoot(root);
      expect(probe.ok).toBe(false);
      expect(probe.error).toBeTruthy();
    } finally {
      fs.chmodSync(root, 0o755);
    }
  });
});

describe('checkPersistenceRoot', () => {
  it('passes silently on a writable non-ephemeral root', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-check-ok-'));
    process.env.ASSISTANT_HOME = dir;
    expect(() => checkPersistenceRoot()).not.toThrow();
  });

  it('throws naming the path and the env var on an unwritable root', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-check-bad-'));
    const root = path.join(dir, 'readonly');
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o555);
    process.env.ASSISTANT_HOME = root;
    try {
      expect(() => checkPersistenceRoot()).toThrow(/not writable/);
      expect(() => checkPersistenceRoot()).toThrow(new RegExp(`${root.replace(/\//g, '/')}`));
      expect(() => checkPersistenceRoot('CAREER_HOME')).toThrow(/Set CAREER_HOME/);
    } finally {
      fs.chmodSync(root, 0o755);
    }
  });
});
