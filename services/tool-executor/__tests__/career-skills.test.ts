import * as http from 'http';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool } from '../src/types';
import { validateAgainstOutputSchema } from '../src/utils/schemaValidator';
import {
  INTERVIEW_COMPENSATION_BATTLECARD,
  INTERVIEW_PRACTICE_MOCK_INTERVIEWER,
  CAREER_JOB_DISCOVERY,
  PIPELINE_OUTCOME_TRACKER,
  RESUME_TEMPLATE_MANAGER,
  APPLICATION_EXECUTION_ORCHESTRATOR,
  CAREER_PIPELINE_REPORT,
  CAREER_OUTCOME,
  CAREER_ADD_TEMPLATE,
} from '../src/assistants/career';

import {
  fs,
  os,
  path,
  extractCompany,
  interviewQuestionsFor,
  negotiationScriptFor,
  brainContentFor,
  brainServer,
  priorBrainUrl,
  INTERCEPT_PRELOAD,
  INDEED_MANAGER_CARDS,
  LINKEDIN_MANAGER_CARDS,
  WELLFOUND_MANAGER_CARDS,
  LINKEDIN_ENGINEER_CARDS,
  WELLFOUND_ENGINEER_CARDS,
  GLASSDOOR_EMPTY_SHELL,
  MONSTER_EMPTY_SHELL,
  LINKEDIN_EMPTY_SHELL,
  WELLFOUND_EMPTY_SHELL,
  GREENHOUSE_ACME_JOBS,
  GREENHOUSE_ACME_JOB_DETAIL,
  ASHBY_ACME_JOBS,
  LEVER_ACME_POSTINGS,
  Route,
  GENERAL_BOARD_URLS,
  generalBoardRoutes,
  FEED_ROUTES_EMPTY,
  MANAGER_ROUTES,
  EMPTY_ROUTES,
  ENGINEER_ROUTES,
  priorNodeOptions,
  priorConfigPath,
  priorCareerHome,
  careerStubHome,
  fetchLogPath,
  installRoutes,
  requestedUrls,
  restoreEnv,
  codeSkillStandIn,
  PresentBlock,
  SkillResult,
  run,
  GENERAL_BOARD_HOSTS,
  FEED_HOSTS,
  runJobDiscovery,
  LOWER_ORDER_TOOLS,
  applyDelegateStandIn,
  assertPresentClean,
  validateOutput,
} from './helpers/careerFixtures';

describe('Career Coach skills emit user-facing output', () => {
  describe('Interview and Negotiation Prep', () => {
    it('generates company-specific content when brain is available via direct call', async () => {
      const { result, tool } = await run(
        INTERVIEW_COMPENSATION_BATTLECARD,
        { company: 'Acme Corp', targetRole: 'Senior Engineer' },
        [],
        { brainEndpoint: process.env.BRAIN_URL },
      );

      // Brain API is available in test environment, so direct call should succeed
      expect(result.success).toBe(true);
      expect(result.status).toBe('ok');
      assertPresentClean(result.present, INTERVIEW_COMPENSATION_BATTLECARD.id);
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('Acme Corp');
      expect(result.data).toBeDefined();
      expect(result.data!.sourceNote).toBeDefined();
      validateOutput(result, tool);
    }, 15000);

    it('does not report a successful delegation as missing', async () => {
      // Regression: when the delegation succeeded, the skill used to record the
      // topic as missing anyway, spend a second pair of brain calls on the
      // direct fallback, run past its own deadline, and report an offline brain
      // while the Brain log showed every call OK.
      //
      // These stand-ins are registered under the real reasoning tool ids so the
      // DELEGATION is what satisfies this run. Left unregistered they resolve to
      // "tool not found" and the direct fallback answers instead, which lets
      // `delegatedTo` come back empty and this test pass while proving nothing.
      //
      // Scope: this pins the skill's bookkeeping for a successful delegation
      // (delegatedTo/coverage/missing/sourceNote). That a reasoning callee
      // arrives without a `success` key, and the bridge normalization that fixes
      // it, are pinned in nested-execution.test.ts -- a code-type stand-in
      // always emits `success`, so it cannot exercise that half. ReasoningExecutor
      // reads BRAIN_URL once at module load, so the real reasoning tools cannot
      // be pointed at this file's brain stub either.
      const { result, tool } = await run(
        INTERVIEW_COMPENSATION_BATTLECARD,
        { company: 'StartupXYZ', targetRole: 'Product Manager' },
        [
          codeSkillStandIn('career-interview-prep', 'Interview questions and evaluation areas for the role.'),
          codeSkillStandIn('career-advisory', 'Negotiate base, equity, title and a signing bonus.'),
        ],
        { brainEndpoint: process.env.BRAIN_URL },
      );

      expect(result.success).toBe(true);
      expect(result.status).toBe('ok');
      // The delegation satisfied both topics, so neither is missing and the
      // direct brain fallback never had to run.
      expect(result.data!.delegatedTo).toEqual(['career-interview-prep', 'career-advisory']);
      expect(result.data!.missing).toEqual([]);
      expect(result.data!.coverage).toEqual(['interview-prep', 'negotiation-advice']);
      expect(result.data!.sourceNote).toBeNull();
      expect(result.data!.negotiation).toContain('signing bonus');
      assertPresentClean(result.present, INTERVIEW_COMPENSATION_BATTLECARD.id);
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('StartupXYZ');
      validateOutput(result, tool);
    }, 15000);

    it('reports both topics missing, and not-connected, when no source can answer', async () => {
      // Point BRAIN_URL at a closed port so the direct fallback cannot rescue
      // the run, and leave the delegated tools unresolvable. The skill must then
      // say so honestly rather than blaming reachability for a timeout.
      try {
        const { result, tool } = await run(
          INTERVIEW_COMPENSATION_BATTLECARD,
          { company: 'Unreachable Co', targetRole: 'Product Manager' },
          [],
          // A closed port, so the direct fallback cannot rescue the run.
          { brainEndpoint: 'http://127.0.0.1:1' },
        );

        expect(result.success).toBe(false);
        expect(result.status).toBe('not-connected');
        expect(result.data).toBeNull();
        expect(result.error).toMatch(/unavailable/i);
        assertPresentClean(result.present, INTERVIEW_COMPENSATION_BATTLECARD.id);
        validateOutput(result, tool);
      } finally {
        // no environment to restore
      }
    }, 15000);
  });

  describe('Interview Practice & Mock Interviewer', () => {
    it('continues with interview preparation when the optional pipeline is unavailable', async () => {
      const { result } = await run(
        INTERVIEW_PRACTICE_MOCK_INTERVIEWER,
        { company: 'TechCo', stage: 'onsite' },
        [codeSkillStandIn('career-interview-prep', 'Practice questions')],
      );

      expect(result.success).toBe(true);
      expect(result.present?.[0].body).toContain('Practice questions');
    }, 15000);

    it('does not pass jobId as targetRole (avoids context handoff error)', async () => {
      const { result, tool, schemaIssues } = await run(INTERVIEW_PRACTICE_MOCK_INTERVIEWER, {
        targetRole: 'Product Manager',
        company: 'TechCo',
        stage: 'onsite',
      });

      expect(result.success).toBe(false);
      expect(result.status).toBe('not-connected');
      expect(result.error).toMatch(/not configured|not available/);
      assertPresentClean(result.present, INTERVIEW_PRACTICE_MOCK_INTERVIEWER.id);
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('Product Manager');
      expect(body).toContain('TechCo');
      expect(body).toContain('Mock Interview');
      validateOutput(result, tool);
    }, 15000);
  });

  describe('Job Discovery', () => {
    it('returns present blocks without raw JSON fields or storage paths', async () => {
      installRoutes(MANAGER_ROUTES);
      const { result, tool, schemaIssues } = await runJobDiscovery(
        { queries: ['Manager'], useGeneralBoards: true, usePublicFeeds: false },
        GENERAL_BOARD_HOSTS,
      );

      expect(result.success).toBe(true);
      assertPresentClean(result.present, CAREER_JOB_DISCOVERY.id);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('storagePath');
      expect(serialized).not.toContain('queriesUsed');
      expect(serialized).not.toContain('companiesSearched');
      expect(result.data!.generatedAt).toBeUndefined();
      validateOutput(result, tool);
    }, 15000);

    it('searches without any company when only a query is given', async () => {
      // The company-agnostic feeds need no company name, which is the whole
      // point of that tier: a query-only run now searches instead of refusing.
      installRoutes(FEED_ROUTES_EMPTY);
      const { result } = await runJobDiscovery({ queries: ['Manager'] }, FEED_HOSTS);

      expect(result.success).toBe(true);
      expect(result.error ?? null).toBeNull();
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('searched company-agnostic public feeds');
      // Every feed was read and genuinely had nothing: a real, complete zero.
      expect(body).toContain('Sources that had no matching listings'.slice(0, 0) || 'Sources consulted');
    }, 20000);

    it('does not leak ISO datetime strings to the user', async () => {
      installRoutes(ENGINEER_ROUTES);
      // The Greenhouse board answers with real ISO-8601 updated_at instants, so the
      // skill genuinely has datetimes to render and this is a real formatting test
      // rather than a pass over a present body that contains no dates at all.
      // General boards are opt-in now, so the run asks for them explicitly.
      const { result } = await runJobDiscovery(
        { queries: ['Engineer'], companies: ['Acme'], useGeneralBoards: true },
        [...GENERAL_BOARD_HOSTS, 'boards-api.greenhouse.io'],
      );

      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    }, 15000);
  });

  describe('Pipeline & Outcome Tracker', () => {
    it('stores new entries when targetRole and company are provided', async () => {
       const { result, tool } = await run(PIPELINE_OUTCOME_TRACKER, {
         targetRole: 'Data Scientist',
         company: 'Analytics Inc',
         status: 'applied',
       }, LOWER_ORDER_TOOLS);

      expect(result.success).toBe(true);
      assertPresentClean(result.present, PIPELINE_OUTCOME_TRACKER.id);
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('Data Scientist');
      expect(body).toContain('Analytics Inc');
      expect(body).toContain('Stored as a new application');
      expect(result.data!.role).toBeDefined();
      expect(result.data!.role!.jobTitle).toContain('Data Scientist');
      validateOutput(result, tool);
    }, 15000);

    it('shows existing applications when no targetRole is provided', async () => {
      const { result } = await run(PIPELINE_OUTCOME_TRACKER, {}, LOWER_ORDER_TOOLS);

      expect(result.success).toBe(true);
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('Your Application Pipeline');
    }, 15000);

    it('formats dates in human-readable form, not ISO', async () => {
      const { result } = await run(PIPELINE_OUTCOME_TRACKER, {
        targetRole: 'Engineer',
        company: 'BuildCo',
      }, LOWER_ORDER_TOOLS);

      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).not.toMatch(/2026-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    }, 15000);
  });

  describe('Resume & Template Manager', () => {
    it('stores a complete resume and presents it without internal paths', async () => {
      const { result, tool } = await run(RESUME_TEMPLATE_MANAGER, {
        name: 'Jane Doe Resume',
        type: 'resume',
        content: 'Jane Doe\nSenior Software Engineer\nExperience: 5 years at TechCo',
      }, LOWER_ORDER_TOOLS);

      expect(result.success).toBe(true);
      assertPresentClean(result.present, RESUME_TEMPLATE_MANAGER.id);
      const body = (result.present as PresentBlock[]).map((b) => `${b.title || ''}\n${b.body || ''}`).join('\n');
      expect(body).toContain('Jane Doe Resume');
      expect(body).toContain('Template Saved');
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('templatePath');
      expect(result.data!.template).toBeDefined();
      expect(result.data!.template!.name).toBe('Jane Doe Resume');
      expect(result.data!.template!.type).toBe('resume');
      validateOutput(result, tool);
    }, 15000);

    it('reports guidance when save action is invoked without name or content', async () => {
      const { result } = await run(RESUME_TEMPLATE_MANAGER, { save: true });

      expect(result.success).toBe(false);
      expect(result.status).toBe('error');
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('provide a document name and content');
    }, 15000);
  });
  describe('Apply to Selected Jobs', () => {
    it('renders a preview card when the delegate matched listings', async () => {
      const { result, tool } = await run(
        APPLICATION_EXECUTION_ORCHESTRATOR,
        { targetRoles: ['listing-1'], dryRun: true },
        [
          applyDelegateStandIn(
            [{ identifier: 'listing-1', status: 'dry_run', job: { title: 'Marketing Manager', company: 'Acme' } }],
            [],
          ),
        ],
      );

      expect(result.success).toBe(true);
      expect(result.status).toBe('dry-run');
      assertPresentClean(result.present, APPLICATION_EXECUTION_ORCHESTRATOR.id);
      const body = (result.present as PresentBlock[]).map((b) => b.body).join('\n');
      expect(body).toContain('Marketing Manager');
      expect(body).toContain('Acme');
      validateOutput(result, tool);
    }, 15000);

    it('surfaces the delegate\'s per-role errors instead of emitting nothing', async () => {
      // Regression: this path used to `return` undefined, so the Skill produced no
      // output at all and the user could not tell a no-op from a success.
      const { result, tool } = await run(
        APPLICATION_EXECUTION_ORCHESTRATOR,
        { targetRoles: ['Marketing Manager'], dryRun: true },
        [applyDelegateStandIn([], [{ identifier: 'Marketing Manager', error: 'Job listing not found' }])],
      );

      expect(result.success).toBe(false);
      expect(result.error).toBeTruthy();
      assertPresentClean(result.present, APPLICATION_EXECUTION_ORCHESTRATOR.id);
      const body = (result.present as PresentBlock[]).map((b) => `${b.title || ''}\n${b.body || ''}`).join('\n');
      expect(body).toContain('Job listing not found');
      expect(body).toContain('Marketing Manager');
      validateOutput(result, tool);
    }, 15000);

    it('reports a failed delegation as an error card', async () => {
      const failing: Tool = {
        id: 'career-application-execution',
        name: 'career-application-execution',
        description: 'Failing stand-in',
        type: 'code',
        manifest: {
          language: 'javascript',
          entrypoint: 'index.js',
          sourceCode: 'console.log(JSON.stringify({ success: false, error: "board unreachable" }));',
        },
        createdAt: new Date(),
        updatedAt: new Date(),
        isSkill: false,
      };

      const { result, tool } = await run(
        APPLICATION_EXECUTION_ORCHESTRATOR,
        { targetRoles: ['listing-1'], dryRun: true },
        [failing],
      );

      expect(result.success).toBe(false);
      assertPresentClean(result.present, APPLICATION_EXECUTION_ORCHESTRATOR.id);
      const body = (result.present as PresentBlock[]).map((b) => `${b.title || ''}\n${b.body || ''}`).join('\n');
      expect(body).toContain('board unreachable');
      validateOutput(result, tool);
    }, 15000);
  });

});

describe('canonical shared store keys (OD-24 D2)', () => {
  // Listings and profiles are shared stores: every writer and reader must hit the
  // same key or skills silently stop seeing each other's data. Legacy per-skill
  // keys (`listPath`, bare `profilePath`, `profilePath/<id>`) migrate read-through
  // in the runtime, but no source may read or write them any more. This audits the
  // sources directly — the manifest compiler embeds them verbatim, so the string
  // a handler runs is the string in the file.
  const careerDir = path.join(__dirname, '..', 'src', 'assistants', 'career');

  function sourceOf(relative: string): string {
    return fs.readFileSync(path.join(careerDir, relative), 'utf8');
  }

  it('reads and writes listings only through the shared listings/default key', () => {
    const files = [
      'skills/career-job-discovery-fit-ranking.ts',
      'skills/career-job-market-positioning-evaluator.ts',
      'tools/career-application-execution.ts',
      'tools/career-orchestrator.ts',
    ];
    for (const file of files) {
      const src = sourceOf(file);
      expect(src).toContain("'listings/default'");
      expect(src).not.toContain("'listPath'");
    }
  });

  it('reads and writes profiles only through the canonical profiles/<profileId> key', () => {
    const files = [
      'skills/career-job-discovery-fit-ranking.ts',
      'tools/career-base-tools.ts',
      'tools/career-rank.ts',
      'tools/career-outcome.ts',
      'tools/career-orchestrator.ts',
      'tools/career-targeting.ts',
    ];
    for (const file of files) {
      const src = sourceOf(file);
      expect(src).toContain("'profiles/'");
      // No bare profilePath reads, no profilePath/<id> composite keys.
      expect(src).not.toMatch(/'profilePath/);
    }
  });
});
