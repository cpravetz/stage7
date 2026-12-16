import * as http from 'http';
import { ToolExecutor } from '../../src/services/ToolExecutor';
import { Tool } from '../../src/types';
import { validateAgainstOutputSchema } from '../../src/utils/schemaValidator';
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
} from '../../src/assistants/career';
import {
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
} from './careerCardFixtures';
export const fs = require('fs');
export const os = require('os');
export const path = require('path');

export function extractCompany(prompt: string): string {
  const match = /\bat ([^.]+)\.?/.exec(String(prompt || ''));
  return match ? match[1].trim() : 'the company';
}

export function interviewQuestionsFor(company: string): string {
  return [
    `Walk me through the most complex system you have designed and owned at ${company}.`,
    'How do you measure the impact of your work on business outcomes?',
    'Describe a time you disagreed with a technical decision. How did you handle it?',
    'What trade-offs did you make when shipping under a tight deadline?',
    'How would you approach your first 90 days in this role?',
  ].join('\n');
}

export function negotiationScriptFor(company: string): string {
  return [
    `Negotiation script for ${company}:`,
    'Anchor the conversation on total compensation, not base salary alone.',
    'Research the market range for the role before the first call.',
    'Ask for equity, signing bonus, and title in addition to base.',
    'Frame your ask as a mutual investment, not a demand.',
    'Practice a concise, respectful close that leaves room to collaborate.',
  ].join('\n');
}

export function brainContentFor(prompt: string): string {
  const text = String(prompt || '').toLowerCase();
  const company = extractCompany(prompt);
  if (text.includes('interview question')) return interviewQuestionsFor(company);
  if (text.includes('negotiation')) return negotiationScriptFor(company);
  return 'No tailored guidance was available for this request.';
}

// Skills are executed by CodeExecutor, which spawns a real `node` child process.
// The child inherits process.env but has its own native fetch, so an in-process
// `global.fetch` mock is invisible to it. Run a real HTTP server on an ephemeral
// port and point BRAIN_URL at it so the child can actually reach the brain stub.
export let brainServer: http.Server;
export const priorBrainUrl = process.env.BRAIN_URL;

beforeAll(async () => {
  brainServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const respond = (status: number, payload: unknown) => {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
      };

      if (req.method === 'POST' && (req.url || '').split('?')[0] === '/api/brain/complete') {
        let request: { prompt?: string; options?: { maxTokens?: number } } = {};
        try {
          request = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch (e) {
          respond(400, { error: 'invalid JSON body' });
          return;
        }
        respond(200, {
          content: brainContentFor(request.prompt || ''),
          model: 'brain-selected-model',
          provider: 'openrouter',
          tokensUsed: 100,
        });
        return;
      }

      respond(404, { error: 'not found' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    brainServer.once('error', onError);
    brainServer.listen(0, '127.0.0.1', () => {
      brainServer.removeListener('error', onError);
      // Surface later accept-time errors loudly instead of silently hanging tests.
      brainServer.on('error', (err) => {
        throw err;
      });
      resolve();
    });
  });

  const address = brainServer.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind brain stub HTTP server to a TCP port');
  }
  process.env.BRAIN_URL = `http://127.0.0.1:${address.port}`;
});

beforeAll(() => {
  if (!fs.existsSync(INTERCEPT_PRELOAD)) {
    throw new Error(`Missing job-board fetch interceptor preload at ${INTERCEPT_PRELOAD}`);
  }
  careerStubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'career-skills-home-'));
  process.env.CAREER_HOME = careerStubHome;
  const requireFlag = `--require ${INTERCEPT_PRELOAD}`;
  process.env.NODE_OPTIONS = priorNodeOptions ? `${priorNodeOptions} ${requireFlag}` : requireFlag;
});

afterAll(async () => {
  if (priorBrainUrl === undefined) delete process.env.BRAIN_URL;
  else process.env.BRAIN_URL = priorBrainUrl;
  if (brainServer) {
    await new Promise<void>((resolve) => brainServer.close(() => resolve()));
  }
  restoreEnv('NODE_OPTIONS', priorNodeOptions);
  restoreEnv('CAREER_TEST_FETCH_CONFIG_PATH', priorConfigPath);
  restoreEnv('CAREER_HOME', priorCareerHome);
  try {
    fs.rmSync(careerStubHome, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

// ------------------------------------------------------------- job-board network
//
// career-job-discovery hardcodes every job-board URL (the Greenhouse / Ashby /
// Lever board APIs, the guessed company career pages, and the Indeed / Glassdoor
// / Monster / LinkedIn / Wellfound scrapers). There is no input or env override
// for a base URL, so the skill cannot be pointed at a local server. And the
// assertions in this file are about how a real result set is FORMATTED, which a
// stub that returns nothing cannot demonstrate: with every board unreachable the
// skill returns no listings at all, so the "no ISO datetime leaks" assertion had
// no datetime to be checked against and passed vacuously.
//
// So the boards are stubbed with content, using the same seam the sibling
// career-job-discovery-ledger.test.ts already uses: CodeExecutor spawns a real
// `node` child with `{ ...process.env }`, so NODE_OPTIONS="--require <preload>"
// installs a fetch interceptor INSIDE the child that actually runs the skill.
//
// fixtures/job-board-fetch-intercept.cjs matches the skill's real URL prefixes
// and falls through to the real fetch for anything unmatched, so it can neither
// leak a live request out of this file nor silently swallow unrelated traffic
// (the local BRAIN_URL stub above still goes out over the real stack).
//
// The skill's own source runs unmodified: what is asserted here is the real
// scraper regexes, the real ATS normalisers, and the real output formatting.


export const priorNodeOptions = process.env.NODE_OPTIONS;
export const priorConfigPath = process.env.CAREER_TEST_FETCH_CONFIG_PATH;
export const priorCareerHome = process.env.CAREER_HOME;

export let careerStubHome: string;
export let fetchLogPath: string;

/** Routes are read by the child at preload time, so each test installs its own. */
export function installRoutes(routes: Route[]): void {
  fetchLogPath = path.join(careerStubHome, `fetch-${Date.now()}-${Math.floor(Math.random() * 1e6)}.log`);
  fs.writeFileSync(fetchLogPath, '');
  const configPath = path.join(careerStubHome, 'career-test-fetch-config.json');
  const config = {
    routesBase64: Buffer.from(JSON.stringify(routes), 'utf8').toString('base64'),
    fetchLog: fetchLogPath,
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  process.env.CAREER_TEST_FETCH_CONFIG_PATH = configPath;
}

/** Every URL the child actually requested, so a prefix typo cannot pass silently. */
export function requestedUrls(): string[] {
  return fs
    .readFileSync(fetchLogPath, 'utf8')
    .split('\n')
    .map((line: string) => line.trim())
    .filter(Boolean);
}

export function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/**
 * A `type: 'code'` stand-in for a real reasoning base tool, registered under that
 * tool's id. `__execute_tool` resolves the callee from the registry, so this
 * makes the delegation path actually execute under test instead of failing to
 * resolve and silently handing the run to the skill's direct brain fallback.
 * The summary echoes the input back, so callers can assert the context was
 * threaded through to the delegate.
 */
export function codeSkillStandIn(id: string, summary: string): Tool {
  const source = [
    'var i = typeof __tool_input !== "undefined" && __tool_input ? __tool_input : {};',
    `var who = (i.company || "the company") + " (" + (i.targetRole || i.role || "the role") + ")";`,
    `console.log(JSON.stringify({ success: true, status: "ok", data: { summary: ${JSON.stringify(summary)} + " for " + who }, error: null, present: [] }));`,
  ].join('\n');
  return {
    id,
    name: id,
    description: `Stand-in for ${id}`,
    type: 'code',
    manifest: { language: 'javascript', entrypoint: 'index.js', sourceCode: source },
    createdAt: new Date(),
    updatedAt: new Date(),
    isSkill: false,
  };
}

export interface PresentBlock {
  id: string;
  title?: string;
  body: string;
  kind?: string;
  columns?: string[];
}

export interface SkillResult {
  success?: boolean;
  status?: string;
  error?: string | null;
  data?: {
    role?: { jobTitle?: string };
    template?: { name?: string; type?: string };
    [key: string]: unknown;
  } | null;
  present?: PresentBlock[];
}

export async function run(
  tool: Tool,
  input: Record<string, unknown>,
  registryTools: Tool[] = [],
  config?: Record<string, unknown>,
): Promise<{ result: SkillResult; tool: Tool; schemaIssues: ReturnType<typeof validateAgainstOutputSchema> }> {
  const registry = new Map<string, Tool>();
  for (const t of registryTools) registry.set(t.id, t);
  // The brain endpoint is Skill configuration, not a deployment env var, so the
  // stub server address is passed in per run rather than through BRAIN_URL.
  if (config) tool = { ...tool, externalConfig: config } as unknown as Tool;
  registry.set(tool.id, tool);

  const executor = new ToolExecutor(registry);
  const exec = await executor.execute(tool, input);
  const output = exec.output as { output?: string; outputSchemaIssues?: ReturnType<typeof validateAgainstOutputSchema> } | undefined;

  let result: SkillResult = {};
  if (typeof output?.output === 'string') {
    try {
      result = JSON.parse(output.output) as SkillResult;
    } catch {
      throw new Error(
        `Skill ${tool.id} did not emit parseable JSON. Raw output:\n${String(output?.output).slice(0, 500)}`,
      );
    }
  }
  return { result, tool, schemaIssues: output?.outputSchemaIssues || [] };
}

// The general-board tier is opt-in (useGeneralBoards) and now holds only the
// two boards that actually serve a server-rendered list. Indeed, Glassdoor and
// Monster were removed: they refuse automated requests at the network layer
// from this host, so they contributed a permanent failure to every run.
export const GENERAL_BOARD_HOSTS = ['www.linkedin.com', 'wellfound.com'];

// The company-agnostic feeds are the default tier and need no company name.
export const FEED_HOSTS = ['remoteok.com', 'remotive.com', 'arbeitnow.com', 'jobicy.com', 'weworkremotely.com', 'himalayas.app'];

/**
 * Runs career-job-discovery against the currently installed routes.
 *
 * The host check is a harness precondition, not an assertion about the skill: the
 * interceptor falls through to the real network for any URL it does not match, so
 * a route prefix that drifts out of sync with the skill would otherwise turn this
 * file back into a live-network test that merely happens to pass. Failing loudly
 * here keeps the stub provably non-vacuous. It throws rather than calling expect()
 * for the same reason the ledger sibling file does: the assertion belongs to the
 * test body, this belongs to the fixture.
 */
export async function runJobDiscovery(
  input: Record<string, unknown>,
  expectedHosts: string[],
): Promise<{ result: SkillResult; tool: Tool; schemaIssues: ReturnType<typeof validateAgainstOutputSchema> }> {
  const outcome = await run(CAREER_JOB_DISCOVERY, input);
  const urls = requestedUrls();
  const missing = expectedHosts.filter((host) => !urls.some((u) => u.includes(host)));
  if (missing.length > 0) {
    throw new Error(
      `career-job-discovery never requested stubbed host(s) ${missing.join(', ')}, so the interceptor ` +
        `fell through to the real network. Requested: ${urls.join(', ') || '(none)'}`,
    );
  }
  return outcome;
}

export const LOWER_ORDER_TOOLS = [CAREER_PIPELINE_REPORT, CAREER_OUTCOME, CAREER_ADD_TEMPLATE];

/**
 * A `type: 'code'` stand-in for the apply delegate. The orchestrator used to
 * `return` undefined whenever the delegate matched no listing, which the executor
 * surfaces as "Execution completed with no output" at exit code 0 -- so the only
 * way to pin that regression is to hand it a delegate that legitimately produces
 * an empty application set and assert a rendered card comes back.
 */
export function applyDelegateStandIn(applications: unknown[], errors: unknown[]): Tool {
  const source = [
    'console.log(JSON.stringify({',
    '  success: true,',
    '  status: "dry-run",',
    '  data: {',
    '    applications: ' + JSON.stringify(applications) + ',',
    '    errors: ' + JSON.stringify(errors) + ',',
    '    dryRun: true,',
    '    trackingPath: "applications/tracking.json"',
    '  }',
    '}));',
  ].join('\n');
  return {
    id: 'career-application-execution',
    name: 'career-application-execution',
    description: 'Stand-in for career-application-execution',
    type: 'code',
    manifest: { language: 'javascript', entrypoint: 'index.js', sourceCode: source },
    createdAt: new Date(),
    updatedAt: new Date(),
    isSkill: false,
  };
}



export function assertPresentClean(present: PresentBlock[] | undefined, label: string): void {
  expect(present).toBeDefined();
  expect(Array.isArray(present)).toBe(true);
  expect((present as PresentBlock[]).length).toBeGreaterThan(0);
  for (const block of (present as PresentBlock[])) {
    expect(block.id).toBeTruthy();
    expect(block.body).toBeTruthy();
    expect(block.body).not.toMatch(/undefined|NaN/);
    if (block.title) {
      expect(block.body.startsWith(block.title)).toBe(false);
    }
  }
}

export function validateOutput(result: SkillResult, tool: Tool): void {
  const issues = validateAgainstOutputSchema(
    { success: result.success, status: result.status, data: result.data, present: result.present, error: result.error },
    tool.outputSchema,
  );
  expect(issues).toEqual([]);
}


export {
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
} from './careerCardFixtures';
