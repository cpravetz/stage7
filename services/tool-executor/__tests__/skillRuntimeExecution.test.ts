import type { Tool } from '../src/types';

import {
  ALL,
  Case,
  PERSIST_ENV,
  CASES,
  GLOBAL_STORE,
  RUN_USER_ID,
  runRoot,
  TEST_ROOT,
  seed,
  shim,
  generatedQuizResponse,
  generatedQuizWithoutPointsResponse,
  teacherVersionAnswerKeyResponse,
  quizReviewResponse,
  incorrectShortAnswerQuizResponse,
  mathematicallyIncorrectFractionsQuizResponse,
  ambiguousFractionChoicesQuizResponse,
  execute,
} from './helpers/skillRuntimeFixtures';

describe('Split Skills produce real output when executed', () => {
  it('every case refers to a Skill that exists', () => {
    for (const c of CASES) {
      expect(ALL.some((s) => s.id === c.id)).toBe(true);
    }
  });

  it('every Skill this suite executes is actually registered by the deployed service', () => {
    // The registry under test must match the one the service boots: a Skill that
    // is exported from an array but never composed into buildDefaultTools is
    // unreachable to every user, so a suite over it would prove nothing about
    // the product. Compare the real composition (not source text), which also
    // covers the canonical and lower-order arrays index.ts merges in.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { buildDefaultTools } = require('../src/defaultTools');
    const registered = new Set((buildDefaultTools() as Tool[]).map((tool) => tool.id));
    const orphaned = ALL.filter((tool) => !registered.has(tool.id)).map((tool) => tool.id);
    expect(orphaned).toEqual([]);
  });

  it.each(CASES.map((c) => [c.id, c.expectFailure, c] as const))(
    '%s returns an envelope with no unresolved names',
    async (_id, expectFailure, c) => {
      const { topStatus, topError, raw } = await execute(c);

      // A bare `{status, error}` with no envelope is the config-gate path. It is
      // only acceptable where the case expects to fail.
      if (typeof raw !== 'string') {
        if (expectFailure) {
          expect(topError ?? '').toMatch(expectFailure);
          return;
        }
        throw new Error(`${c.id} produced no output envelope (status=${topStatus}, error=${topError})`);
      }

      // The signature of a name the sandbox could not resolve.
      expect(raw).not.toMatch(/\bis not defined\b/);
      expect(raw).not.toMatch(/\bundefined is not\b/);

      let envelope: Record<string, unknown>;
      try {
        envelope = JSON.parse(raw);
      } catch {
        throw new Error(`${c.id} output is not JSON: ${raw.slice(0, 200)}`);
      }

      if (expectFailure) {
        expect(String(envelope.error ?? '')).toMatch(expectFailure);
        return;
      }

      expect(envelope.error).toBeUndefined();
      expect(envelope.success).toBe(true);

      // A success with nothing rendered is the "completed but the user sees an
      // empty panel" failure.
      const present = envelope.present as Array<{ body?: unknown }> | undefined;
      expect(Array.isArray(present)).toBe(true);
      expect(present!.length).toBeGreaterThan(0);
      expect(String(present![0].body ?? '').length).toBeGreaterThan(0);
    },
  );

  it('a scheduled sweep actually reads its seeded contracts, not an empty store', async () => {
    // This is the case the old seed path silently broke: it seeded
    // `<root>/LEGAL_HOME/contracts-a.json` while the runtime read
    // `<ASSISTANT_HOME>/users/<id>/contracts-a.json`, so `contractsReviewed`
    // was always 0 and only the envelope assertion above ran. Assert the count
    // and the flag, so a regression to the wrong store path fails loudly.
    const sweepCase = CASES.find((c) => c.id === 'contract-document-advisory-scheduled')!;
    const { raw } = await execute(sweepCase);
    const envelope = JSON.parse(raw!) as {
      success: boolean;
      data: { contractsReviewed: number; flagged: Array<{ contractId: string }>; sourcesEmpty: string[] };
    };
    expect(envelope.success).toBe(true);
    expect(envelope.data.contractsReviewed).toBeGreaterThan(0);
    expect(envelope.data.sourcesEmpty).toEqual([]);
    expect(envelope.data.flagged.map((f) => f.contractId)).toContain('c-1');
  });

});
