/**
 * Save without a model (OD-25 D6, spec Decision 5).
 *
 * The Scene, Beat & Dialogue Copilot used to tie saving to generation: with no
 * assistant model configured, the run failed `not-connected` and dropped the
 * user's submission, so a fresh deployment could not even seed a cast. The save
 * path is now detached — the user's own request and named cast persist whether
 * or not generation was available, the run reports success when it saved, and
 * the card names what to configure to get generation. Provenance holds: only
 * cast names the user typed enter the roster; the genre fallback steers
 * generation and never seeds a roster.
 *
 * The tests drive the real sandbox runtime context (plain CommonJS, loaded the
 * way a skill loads it) against a file fixture, with the brain endpoint pointed
 * at a closed port so generation is genuinely unavailable.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool } from '../src/types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SCENE_BEAT_DIALOGUE_COPILOT } = require('../src/assistants/scriptwriting');

const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
let home = '';

// The runtime mirrors every save into a fixed global collection store and its
// loads merge that store with the domain dir — the same behaviour the migration
// tests compensate for. Point it at a per-test temp dir so runs stay independent
// without scraping /tmp.
const ORIGINAL_GLOBAL_STORE_DIR = process.env.STAGE7_GLOBAL_STORE_DIR;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-copilot-save-home-'));
  process.env.ASSISTANT_HOME = home;
  process.env.STAGE7_GLOBAL_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-copilot-save-global-'));
  delete process.env.ARTIFACTS_URL;
});

afterAll(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
  else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
  if (ORIGINAL_GLOBAL_STORE_DIR === undefined) delete process.env.STAGE7_GLOBAL_STORE_DIR;
  else process.env.STAGE7_GLOBAL_STORE_DIR = ORIGINAL_GLOBAL_STORE_DIR;
});

// Drive the real executor, the way a run reaches the skill: the copilot's
// delegation and brain calls both fail (no model), which is the state under test.
async function runCopilot(input: Record<string, unknown>): Promise<any> {
  const tool = SCENE_BEAT_DIALOGUE_COPILOT as unknown as Tool;
  const executor = new ToolExecutor(new Map([[tool.id, tool]]));
  const exec = await executor.execute(tool, input);
  const raw = (exec as { output?: { output?: string } }).output?.output;
  return typeof raw === 'string' ? JSON.parse(raw) : {};
}

function readStore(key: string): any {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, `${key}.json`), 'utf8'));
  } catch {
    return undefined;
  }
}

describe('Scene Copilot saves without a configured model (OD-25 D6)', () => {
  it('persists the submission and reports success when saving without a model', async () => {
    const result = await runCopilot({
      topic: 'The vault interview',
      scriptId: 'pilot',
      characters: ['VERA', 'MOSS'],
      save: true,
    });

    expect(result.success).toBe(true);
    // The run SUCCEEDED at its persistence job; the status says generation is
    // what is missing, so a stored submission never reads as a failed run.
    expect(result.status).toBe('saved-not-connected');
    expect(result.data).toMatchObject({
      topic: 'The vault interview',
      scriptId: 'pilot',
      scenes: [],
      savedWithoutGeneration: true,
    });

    // The submission itself landed in the scene store.
    const stored = readStore('scene-beat-dialogue');
    expect(Array.isArray(stored)).toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ topic: 'The vault interview', scriptId: 'pilot', savedWithoutGeneration: true });
  });

  it('persists only the user-typed cast on a model-less save', async () => {
    const result = await runCopilot({
      topic: 'The vault interview',
      scriptId: 'pilot',
      characters: ['VERA', 'MOSS'],
      save: true,
    });

    const roster = readStore('characters/pilot');
    expect(Array.isArray(roster)).toBe(true);
    // Exactly what the user named — not the genre fallback. Roster order is
    // the producer's normalized-name sort.
    expect(roster.map((c: any) => c.name)).toEqual(['MOSS', 'VERA']);
    expect(result.data.castRosterPath).toContain('characters/pilot');
  });

  it('seeds no roster from the genre fallback on a model-less save without user cast', async () => {
    const result = await runCopilot({
      topic: 'The vault interview',
      scriptId: 'quiet-house',
      save: true,
    });

    // The submission persists; the genre fallback (PROTAGONIST/ANTAGONIST/…)
    // exists to steer generation and must never become roster content.
    expect(result.success).toBe(true);
    expect(readStore('scene-beat-dialogue')).toHaveLength(1);
    expect(readStore('characters/quiet-house')).toBeUndefined();
    expect(result.data.castRosterPath).toBeNull();
  });

  it('tells the user what was saved and what to configure to get generation', async () => {
    const result = await runCopilot({
      topic: 'The vault interview',
      scriptId: 'pilot',
      save: true,
    });

    const body = (result.present as Array<{ body: string }>).map((b) => b.body).join('\n');
    expect(body).toContain('were saved');
    expect(body).toContain('brainEndpoint');
    // The actionable configuration guidance rides in the result's notice, not
    // in `error`: an error here would classify the persisted run as failed.
    expect(result.notice).toMatch(/brainEndpoint/);
    expect(result.error).toBeUndefined();
  });

  it('fails not-connected and persists nothing when saving is off', async () => {
    const result = await runCopilot({
      topic: 'The vault interview',
      scriptId: 'pilot',
      save: false,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe('not-connected');
    expect(readStore('scene-beat-dialogue')).toBeUndefined();
    expect(readStore('characters/pilot')).toBeUndefined();
  });

  it('fails a generation attempt without a model clearly, naming what to configure', async () => {
    // Saving is off, so the run's only job was generation — a model-less
    // attempt is a genuine failure and must read as one, with the same
    // actionable message the save path carries in its notice.
    const result = await runCopilot({
      topic: 'The vault interview',
      scriptId: 'pilot',
      save: false,
      generate: true,
    });

    expect(result.success).toBe(false);
    const failureText = JSON.stringify(result);
    expect(failureText).toMatch(/brainEndpoint/);
    expect(readStore('scene-beat-dialogue')).toBeUndefined();
  });
});
