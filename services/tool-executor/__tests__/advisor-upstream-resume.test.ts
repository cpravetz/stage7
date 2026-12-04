/**
 * The event-triggered Advisor run persists the uploaded resume (the live repro:
 * save a resume → career.resume.uploaded → the Advisor runs).
 *
 * Discovery derives its search terms from the STORED profile — parsing a
 * headline out of the saved resume text when no target titles exist — so the
 * Advisor must hand the uploaded resume to career-profile-intake (the profile
 * writer) instead of holding it in a bare `{ resumeText }` stand-in. That
 * stand-in had no titles and was never saved, so discovery answered "Nothing
 * to search" even though the run held the resume the whole time.
 *
 * Skills run through the real ToolExecutor/CodeExecutor (child processes),
 * like career-skills.test.ts; discovery and rank are declarative stubs so no
 * network is touched.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../src/data/skills/code-skill-factory';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { JOB_MARKET_POSITIONING_EVALUATOR, CAREER_PROFILE_INTAKE } from '../src/assistants/career';
import { Tool } from '../src/types';

const RESUME_CONTENT = 'Jane Doe\nSenior Engineer\nExperience: 5 years at TechCo';

const stubDiscovery = createDeclarativeCodeSkill({
  id: 'career-job-discovery',
  name: 'Job Discovery (stub)',
  description: 'Test stub: records the queries it was asked to search',
  inputSchema: createSchemaRecord({ queries: SchemaProps.stringArray() }),
  outputSchema: createSchemaRecord({
    success: SchemaProps.boolean(),
    data: SchemaProps.object({ queries: SchemaProps.stringArray(), listings: SchemaProps.objectArray(SchemaProps.object({})) }),
  }),
  handler: async function handler(input, ctx) {
    return { success: true, data: { queries: (input as { queries?: unknown }).queries ?? [], listings: [{ id: 'j1', title: 'Senior Engineer' }] } };
  },
});

const stubRank = createDeclarativeCodeSkill({
  id: 'career-rank',
  name: 'Rank Opportunities (stub)',
  description: 'Test stub: ranks whatever listings it is given',
  inputSchema: createSchemaRecord({ items: SchemaProps.objectArray(SchemaProps.object({})) }),
  outputSchema: createSchemaRecord({
    success: SchemaProps.boolean(),
    data: SchemaProps.object({ ranked: SchemaProps.objectArray(SchemaProps.object({})) }),
  }),
  handler: async function handler(input, ctx) {
    const items = (input as { items?: unknown[] }).items || [];
    return { success: true, data: { ranked: items } };
  },
});

function registryFor(home: string): Map<string, Tool> {
  process.env.ASSISTANT_HOME = home;
  return new Map<string, Tool>([
    [JOB_MARKET_POSITIONING_EVALUATOR.id, JOB_MARKET_POSITIONING_EVALUATOR],
    [CAREER_PROFILE_INTAKE.id, CAREER_PROFILE_INTAKE],
    [stubDiscovery.id, stubDiscovery],
    [stubRank.id, stubRank],
  ]);
}

function runAdvisor(input: Record<string, unknown>, home: string) {
  const executor = new ToolExecutor(registryFor(home));
  return executor.execute(JOB_MARKET_POSITIONING_EVALUATOR, input).then((exec) => {
    const output = exec.output as { output?: string } | undefined;
    return typeof output?.output === 'string' ? (JSON.parse(output.output) as Record<string, unknown>) : {};
  });
}

describe('Market Positioning Advisor: the upstream resume becomes a stored profile', () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'advisor-upstream-resume-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('persists the uploaded resume through intake so discovery has something to derive from', async () => {
    const envelope = {
      // The executor envelope the dispatcher hands an event-triggered run:
      // the template manager's result, serialized.
      output: JSON.stringify({ success: true, data: { template: { id: 'tpl-1', type: 'resume', name: 'resume.md' } } }),
    };

    // The template the envelope points at, as the template manager stored it:
    // the whole template list under the path-shaped 'templates' key.
    fs.writeFileSync(
      path.join(home, 'templates.json'),
      JSON.stringify([{ id: 'tpl-1', type: 'resume', name: 'resume.md', content: RESUME_CONTENT }]),
    );

    const result = await runAdvisor({ upstreamData: envelope }, home);

    // The old failure surfaced here as success:false / "Nothing to search".
    expect(result.success).not.toBe(false);
    expect(String(result.error || '')).not.toContain('Nothing to search');

    // Intake really stored the profile with the uploaded resume text, so both
    // discovery's derivation and later runs can read it.
    const profile = JSON.parse(fs.readFileSync(path.join(home, 'profiles', 'default.json'), 'utf8')) as {
      resume?: { rawText?: string };
    };
    expect(profile.resume?.rawText).toContain('Senior Engineer');
  });

  it('a manual resume input takes the same path', async () => {
    const result = await runAdvisor({ resume: 'Bob Smith\nData Scientist' }, home);
    expect(result.success).not.toBe(false);
    const profile = JSON.parse(fs.readFileSync(path.join(home, 'profiles', 'default.json'), 'utf8')) as {
      resume?: { rawText?: string };
    };
    expect(profile.resume?.rawText).toContain('Data Scientist');
  });
});
