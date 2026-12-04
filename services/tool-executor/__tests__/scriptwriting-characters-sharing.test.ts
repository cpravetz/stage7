/**
 * Shared scriptwriting characters store (OD-24 D2).
 *
 * Characters used to be free-text inputs that rode inside individual outlines —
 * every skill re-typed the cast, and no two skills agreed on it. The Scene
 * Copilot now persists the cast as records under `characters/<scriptId>`, and
 * every scriptwriting skill that cares about characters reads that shared store
 * for its script. Two scripts hold independent rosters.
 *
 * These tests drive the real sandbox runtime against a file fixture and pin the
 * manifest wiring: the shared key exists only if its producer declares a
 * scriptId, its consumers read the same key, and nothing reads the dead
 * `projects` key the scheduled market report used to.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

// The runtime captures STAGE7_GLOBAL_STORE_DIR once at module load, and (since
// OD-25 D5 fix 1) syncs every key — path-shaped ones included — into that
// store's per-user segment. Scope it to a fresh directory for this file so a
// previous run's mirrored rosters cannot reconcile into these fixtures.
const ORIGINAL_GLOBAL_STORE_DIR = process.env.STAGE7_GLOBAL_STORE_DIR;
const globalStoreRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-scriptwriting-global-'));
process.env.STAGE7_GLOBAL_STORE_DIR = globalStoreRoot;

beforeEach(() => {
  // The shared root is per file (one runtime module, one captured dir), but
  // each test must start from a clean slate: a previous test's mirrored
  // roster under characters/ would reconcile into this test's save.
  try {
    fs.rmSync(path.join(globalStoreRoot, 'users'), { recursive: true, force: true });
  } catch {
    // best effort
  }
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const runtime = require('../src/adk/shared/stage7-runtime.js') as {
  createRuntimeContext: (opts?: Record<string, unknown>) => any;
};

import { SCENE_BEAT_DIALOGUE_COPILOT, NARRATIVE_ARC_PACING_EVALUATOR, SCRIPTWRITING_MARKET_REPORT_SCHEDULED } from '../src/assistants/scriptwriting';

const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
const ORIGINAL_ARTIFACTS_URL = process.env.ARTIFACTS_URL;
let home = '';

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-scriptwriting-home-'));
  process.env.ASSISTANT_HOME = home;
  delete process.env.ARTIFACTS_URL;
});

afterAll(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  if (ORIGINAL_ARTIFACTS_URL === undefined) delete process.env.ARTIFACTS_URL;
  else process.env.ARTIFACTS_URL = ORIGINAL_ARTIFACTS_URL;
  if (ORIGINAL_GLOBAL_STORE_DIR === undefined) delete process.env.STAGE7_GLOBAL_STORE_DIR;
  else process.env.STAGE7_GLOBAL_STORE_DIR = ORIGINAL_GLOBAL_STORE_DIR;
  try {
    fs.rmSync(globalStoreRoot, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

function scriptwritingSource(file: string): string {
  return fs.readFileSync(
    path.join(__dirname, '..', 'src', 'assistants', 'scriptwriting', file),
    'utf8',
  );
}

describe('the shared characters/<scriptId> store', () => {
  it('a cast persisted by the Scene Copilot is visible to the other scriptwriting skills for the same script', () => {
    // The copilot's write shape: records keyed by normalized name (see the
    // handler's cast merge; here it is driven through the same store API).
    const copilot = runtime.createRuntimeContext({});
    copilot.store.save('characters/the-heist', [
      { name: 'Vera', role: 'protagonist' },
      { name: 'Moss', role: 'antagonist' },
    ]);

    // Consumers run in their own contexts, as each skill run does.
    const pacing = runtime.createRuntimeContext({});
    const cast = pacing.store.load('characters/the-heist', []);
    expect(cast.map((c: any) => c.name)).toEqual(['Vera', 'Moss']);
  });

  it('two scripts hold independent rosters under the same prefix', () => {
    const a = runtime.createRuntimeContext({});
    a.store.save('characters/the-heist', [{ name: 'Vera' }]);

    const b = runtime.createRuntimeContext({});
    b.store.save('characters/quiet-house', [{ name: 'Ida' }, { name: 'Sol' }]);

    const reader = runtime.createRuntimeContext({});
    expect(reader.store.load('characters/the-heist', []).map((c: any) => c.name)).toEqual(['Vera']);
    expect(reader.store.load('characters/quiet-house', []).map((c: any) => c.name)).toEqual(['Ida', 'Sol']);
    // An unknown script has no roster.
    expect(reader.store.load('characters/unwritten', [])).toEqual([]);
  });

  it('the copilot producer and its consumers are wired to the shared key', () => {
    // Producer: the copilot must take a scriptId (the key segment) and persist
    // to characters/<scriptId> on save.
    const copilotSrc = scriptwritingSource('skills/scene-beat-dialogue-copilot.ts');
    expect(copilotSrc).toContain("'characters/'");
    const scriptIdProp = SCENE_BEAT_DIALOGUE_COPILOT.inputSchema?.properties?.scriptId as any;
    expect(scriptIdProp).toBeDefined();
    expect(scriptIdProp.type).toBe('string');

    // Consumer: the pacing evaluator reads the shared cast for its script.
    const pacingSrc = scriptwritingSource('skills/narrative-arc-pacing-evaluator.ts');
    expect(pacingSrc).toContain("'characters/'");
    expect(NARRATIVE_ARC_PACING_EVALUATOR.inputSchema?.properties?.scriptId).toBeDefined();
  });

  it('the scheduled market report reads no store key without a producer', () => {
    // The dead read (`ctx.store.load('projects', [])`) reported an empty list
    // forever because nothing in the catalogue writes `projects`. The report
    // now reads only keys the scriptwriting skills actually persist.
    const reportSrc = scriptwritingSource('skills/scriptwriting-market-report-scheduled.ts');
    expect(reportSrc).not.toContain("load('projects'");
    for (const key of ['scene-beat-dialogue', 'narrative-arc-pacing', 'genre-market-evaluations']) {
      expect(reportSrc).toContain(`'${key}'`);
    }
    expect(SCRIPTWRITING_MARKET_REPORT_SCHEDULED).toBeDefined();
  });
});
