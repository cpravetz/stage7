import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool } from '../src/types';
import { validateAgainstOutputSchema } from '../src/utils/schemaValidator';
import { CAREER_JOB_DISCOVERY } from '../src/assistants/career';

/**
 * Covers career-job-discovery's per-board status ledger and its run-level outcome.
 *
 * The skill reports ok / no-match / error per board and one run-level
 * status. The contract it is held to is "there is no offline": an inability to
 * retrieve or parse a source is a failure inside this system, not the network's
 * fault, so it is surfaced through success / status / error rather than riding
 * along as an advisory on an otherwise passing run.
 *
 *   board ok       - pages fetched AND listings extracted
 *   board no-match - pages fetched, structure recognised, genuinely nothing matched
 *   board error    - could NOT be retrieved, or was retrieved but not parseable
 *
 *   run ok       - every source answered
 *   run partial  - some answered, some unretrievable  (success: true, error non-null)
 *   run failed   - no source readable                  (success: false, error non-null)
 *   run blocked  - nothing to search                   (success: false, error non-null)
 *
 * The ok and no-match branches are only reachable when a feed actually returns
 * parseable records (or a well-formed document with an empty container). Against
 * the real internet every fetch either fails or returns something the readers do
 * not recognise, so without help those branches would never execute.
 *
 * How the network is controlled without touching production code:
 *
 *  - career-job-discovery hardcodes its feed URLs (https://remoteok.com/api,
 *    https://remotive.com/api/remote-jobs, https://www.arbeitnow.com/api/job-board-api,
 *    https://jobicy.com/api/v2/remote-jobs, https://weworkremotely.com/remote-jobs.rss,
 *    https://himalayas.app/jobs/rss). There is NO input or env override for the
 *    base URL, so the skill cannot be pointed at a local http server. That is a
 *    reported testability gap, not something this file works around by editing
 *    the skill.
 *  - CodeExecutor spawns `node [scriptPath]` with `{ ...process.env }`, so
 *    NODE_OPTIONS="--require <preload>" is inherited by the child and installs a
 *    fetch interceptor *inside the child process*. This is the only seam that
 *    reaches the skill's real network layer; an in-process global.fetch mock in
 *    the Jest process is invisible to it.
 *
 * Every route below must therefore match the skill's real URL prefix. A prefix
 * typo silently falls through to the real network inside the interceptor, so
 * each scenario also asserts that every source was really requested.
 *
 * The skill's own source is executed unmodified, so what is asserted here is the
 * real scraper regexes, the real summarizeBoard, and the real ledger.
 */

const INTERCEPT_PRELOAD = path.join(__dirname, 'fixtures', 'job-board-fetch-intercept.cjs');

// ---------------------------------------------------------------- board fixtures
//
// Fixtures for the default source tier: company-agnostic public feeds. Two
// shapes are covered deliberately.
//
//   JSON feeds   the documented array container is present and either holds rows
//                or is empty. An absent or wrong-typed container must throw, so a
//                silent API change reads as broken rather than as "no jobs".
//   RSS feeds    there is no array to type-check, so the split keys off a
//                listing signal that only a populated feed carries.

// --- JSON feeds -------------------------------------------------------------

const REMOTEOK_WITH_CARDS = JSON.stringify([
  { legal: 'RemoteOK API terms' },
  { id: 90001, position: 'Senior Platform Engineer', company_name: 'Alpha Analytics', location: 'Worldwide', tags: 'aws, go', date: '2026-09-20T10:00:00Z', url: 'https://remoteok.com/remote-jobs-alpha-1', apply_url: 'https://alpha.example.com/apply/1', description: 'Build platforms', min_salary: 150000, max_salary: 190000 },
  { id: 90002, position: 'Staff Site Reliability Engineer', company_name: 'Beta Robotics', location: 'Remote - EU', tags: 'kubernetes', date: '2026-09-21T10:00:00Z', url: 'https://remoteok.com/remote-jobs-beta-2', apply_url: 'https://beta.example.com/apply/2', description: 'Keep systems up' },
]);

// Present-and-empty container: a real answer, not a failure.
const REMOTEOK_EMPTY = JSON.stringify([{ legal: 'RemoteOK API terms' }]);

// The documented container is absent: a markup change, which must throw.
const REMOTEOK_BROKEN = JSON.stringify({ unexpected: true, notice: 'moved' });

const REMOTIVE_WITH_CARDS = JSON.stringify({
  jobs: [
    { id: 80001, title: 'Backend Engineer II', company_name: 'Delta Logistics', candidate_required_location: 'Worldwide', publication_date: '2026-09-22', url: 'https://remotive.com/remote-jobs-delta-1', description: 'APIs at scale', category: 'software-dev' },
    { id: 80002, title: 'Principal Data Engineer', company_name: 'Epsilon Media', candidate_required_location: 'Europe', publication_date: '2026-09-23', url: 'https://remotive.com/remote-jobs-epsilon-2', description: 'Data platform' },
  ],
});
const REMOTIVE_EMPTY = JSON.stringify({ jobs: [] });
// Wrong-typed container: must throw rather than report zero.
const REMOTIVE_BROKEN = JSON.stringify({ jobs: null });

const ARBEITNOW_WITH_CARDS = JSON.stringify({
  data: [
    { slug: 'cloud-engineer-zeta-1', title: 'Cloud Engineer', company_name: 'Zeta Networks', location: 'Berlin', remote: false, created_at: '2026-09-19T08:00:00Z', url: 'https://www.arbeitnow.com/view/cloud-engineer-zeta-1', description: 'Kubernetes and AWS', tags: ['devops'] },
    { slug: 'senior-engineer-payments-eta-1', title: 'Senior Engineer, Payments', company_name: 'Eta Bank', location: 'New York, NY', remote: false, created_at: '2026-09-27T08:00:00Z', url: 'https://www.arbeitnow.com/view/senior-engineer-payments-eta-1', description: 'Payments platform', tags: ['backend'] },
  ],
});
const ARBEITNOW_EMPTY = JSON.stringify({ data: [] });
const ARBEITNOW_BROKEN = JSON.stringify({ results: [] });

const JOBICY_WITH_CARDS = JSON.stringify({
  jobs: [
    { id: 70001, jobTitle: 'Engineering Manager', companyName: 'Theta Insurance', jobGeo: ['Remote'], pubDate: '2026-09-25', url: 'https://jobicy.com/jobs/engineering-manager-theta-1', jobDescription: '<p>Lead a team</p>', annualSalaryMin: 120000, annualSalaryMax: 150000, jobType: 'full_time' },
    { id: 70002, jobTitle: 'Founding Engineer', companyName: 'Iota Labs', jobGeo: ['Remote', 'Worldwide'], pubDate: '2026-09-26', url: 'https://jobicy.com/jobs/founding-engineer-iota-2', jobDescription: 'Zero to one', jobType: 'full_time' },
  ],
});
const JOBICY_EMPTY = JSON.stringify({ jobs: [] });
const JOBICY_BROKEN = JSON.stringify({ jobs: 'not-an-array' });

// --- RSS feeds --------------------------------------------------------------

const WWR_WITH_CARDS = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>We Work Remotely</title>
<item>
  <title>Senior Backend Engineer, Platform</title>
  <link>https://weworkremotely.com/remote-jobs-senior-backend-engineer-platform</link>
  <description>Work on our platform.</description>
  <pubDate>Mon, 21 Sep 2026 10:00:00 +0000</pubDate>
</item>
<item>
  <title>Founding Full-stack Engineer</title>
  <link>https://weworkremotely.com/remote-jobs-founding-full-stack-engineer</link>
  <description>Be the first engineer.</description>
  <pubDate>Tue, 22 Sep 2026 10:00:00 +0000</pubDate>
</item>
</channel></rss>`;

// A well-formed feed carrying zero items: the genuinely-empty case.
const WWR_EMPTY = '<?xml version="1.0"?><rss version="2.0"><channel><title>We Work Remotely</title></channel></rss>';

// A document that is not a feed at all: markup changed, so it must throw
// rather than report zero listings.
const WWR_BROKEN = '<html><body><main id="app"><div>Re-hydrating</div></main></body></html>';

const HIMALAYAS_EMPTY = '<?xml version="1.0"?><rss version="2.0"><channel><title>Himalayas</title></channel></rss>';

interface Route {
  urlPrefix: string;
  status?: number;
  body?: string;
  bodies?: Record<string, string>;
  queryParam?: string;
}

const QUERY = 'Engineer';

// The default source tier is the company-agnostic public feeds. Three of them
// are JSON APIs and two are RSS, so both shapes are covered: the empty-vs-broken
// contract has to hold for a documented array container AND for a feed document
// with no array to type-check at all.
const BOARD_ROUTES: Route[] = [
  { urlPrefix: 'https://remoteok.com/api', body: REMOTEOK_WITH_CARDS },
  { urlPrefix: 'https://remotive.com/api/remote-jobs', body: REMOTIVE_WITH_CARDS },
  { urlPrefix: 'https://www.arbeitnow.com/api/job-board-api', body: ARBEITNOW_WITH_CARDS },
  { urlPrefix: 'https://jobicy.com/api/v2/remote-jobs', body: JOBICY_WITH_CARDS },
  { urlPrefix: 'https://weworkremotely.com/remote-jobs.rss', body: WWR_WITH_CARDS },
  { urlPrefix: 'https://himalayas.app/jobs/rss', body: HIMALAYAS_EMPTY },
];

/** Every feed, and the host fragment the fetch log will show for it. */
const BOARD_HOSTS: Record<string, string> = {
  remoteok: 'remoteok.com',
  remotive: 'remotive.com',
  arbeitnow: 'arbeitnow.com',
  jobicy: 'jobicy.com',
  weworkremotely: 'weworkremotely.com',
  himalayas: 'himalayas.app',
};

/** Expected per-source extraction counts for BOARD_ROUTES. */
const BOARD_COUNTS: Record<string, number> = {
  remoteok: 2,
  remotive: 2,
  arbeitnow: 2,
  jobicy: 2,
  weworkremotely: 2,
  // Himalayas is stubbed as an empty feed in the "every source answers" case:
  // this test is about the ok path, and a source that answers with nothing is
  // still a source that answered.
  himalayas: 0,
};
const TOTAL_CARDS = 10;

// --------------------------------------------------------------------- harness

const priorNodeOptions = process.env.NODE_OPTIONS;
const priorConfigPath = process.env.CAREER_TEST_FETCH_CONFIG_PATH;
const priorCareerHome = process.env.CAREER_HOME;

let careerHome: string;
let fetchLog: string;

beforeAll(() => {
  careerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'career-ledger-home-'));
  process.env.CAREER_HOME = careerHome;
  const requireFlag = `--require ${INTERCEPT_PRELOAD}`;
  process.env.NODE_OPTIONS = priorNodeOptions
    ? `${priorNodeOptions} ${requireFlag}`
    : requireFlag;
  if (!fs.existsSync(INTERCEPT_PRELOAD)) {
    throw new Error(`Missing fetch interceptor preload at ${INTERCEPT_PRELOAD}`);
  }
});

afterAll(() => {
  restoreEnv('NODE_OPTIONS', priorNodeOptions);
  restoreEnv('CAREER_TEST_FETCH_CONFIG_PATH', priorConfigPath);
  restoreEnv('CAREER_HOME', priorCareerHome);
  try {
    fs.rmSync(careerHome, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

interface BoardEntry {
  board: string;
  status: string;
  count: number;
  note: string;
  queries?: number;
}

interface FailureEntry {
  board: string;
  status: string;
  note: string;
}

interface DiscoveryData {
  listings: Array<Record<string, unknown>>;
  total: number;
  byBoard: BoardEntry[];
  failures: FailureEntry[];
  failureCount: number;
  note: string;
}

interface DiscoveryOutput {
  success?: boolean;
  status?: string;
  error?: string | null;
  data?: DiscoveryData;
  present?: Array<{ id: string; title?: string; body: string; links?: Array<{ label: string; url: string; detail?: string }> }>;
}

function installRoutes(routes: Route[]): void {
  fetchLog = path.join(careerHome, `fetch-${Date.now()}-${Math.floor(Math.random() * 1e6)}.log`);
  fs.writeFileSync(fetchLog, '');
  const configPath = path.join(careerHome, 'career-test-fetch-config.json');
  const config = {
    routesBase64: Buffer.from(JSON.stringify(routes), 'utf8').toString('base64'),
    fetchLog,
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  process.env.CAREER_TEST_FETCH_CONFIG_PATH = configPath;
}

/** Every URL the child actually requested, proving the boards were really probed. */
function requestedUrls(): string[] {
  return fs
    .readFileSync(fetchLog, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

async function runDiscovery(
  input: Record<string, unknown>,
): Promise<{ out: DiscoveryOutput; boardByName: Map<string, BoardEntry>; urls: string[]; tool: Tool }> {
  const registry = new Map<string, Tool>();
  registry.set(CAREER_JOB_DISCOVERY.id, CAREER_JOB_DISCOVERY);
  const exec = await new ToolExecutor(registry).execute(CAREER_JOB_DISCOVERY, input);

  const output = exec.output as { output?: string; outputSchemaIssues?: ReturnType<typeof validateAgainstOutputSchema> } | undefined;
  if (typeof output?.output !== 'string') {
    throw new Error(`career-job-discovery produced no stdout. error=${String(exec.error).slice(0, 300)}`);
  }
  const out = JSON.parse(output.output) as DiscoveryOutput;
  if (output?.outputSchemaIssues && output.outputSchemaIssues.length > 0) {
    throw new Error(`career-job-discovery violated its outputSchema: ${JSON.stringify(output.outputSchemaIssues)}`);
  }
  // The default tier is the company-agnostic feeds, so the ledger keys are read
  // off the feed: prefix. Sources that did not answer keep their raw board id
  // in data.failures, which is what the run-level assertions check.
  const boardByName = new Map<string, BoardEntry>();
  for (const entry of out.data?.byBoard || []) {
    if (entry.board.startsWith('feed:')) boardByName.set(entry.board.slice('feed:'.length), entry);
  }
  return { out, boardByName, urls: requestedUrls(), tool: CAREER_JOB_DISCOVERY };
}

function presentBody(out: DiscoveryOutput, id: string): string {
  const block = (out.present || []).find((b) => b.id === id);
  if (!block) {
    throw new Error(`expected a present block with id "${id}", got: ${(out.present || []).map((b) => b.id).join(', ') || '(none)'}`);
  }
  return block.body;
}

function presentTitle(out: DiscoveryOutput, id: string): string {
  const block = (out.present || []).find((b) => b.id === id);
  if (!block) {
    throw new Error(`expected a present block with id "${id}", got: ${(out.present || []).map((b) => b.id).join(', ') || '(none)'}`);
  }
  return block.title ?? '';
}

function blockIds(out: DiscoveryOutput): string[] {
  return (out.present || []).map((b) => b.id);
}

/** The skill's own output must satisfy its declared outputSchema on every path. */
function expectSchemaValid(out: DiscoveryOutput, tool: Tool): void {
  expect(
    validateAgainstOutputSchema(
      { success: out.success, status: out.status, data: out.data, present: out.present, error: out.error ?? null },
      tool.outputSchema,
    ),
  ).toEqual([]);
}

// ----------------------------------------------------------------------- tests

describe('career-job-discovery per-board status ledger (network stubbed) (part 3)', () => {
  it('distinguishes no-match from a retrieval failure for the same query across boards in one run', async () => {
    // One run must place every source in the right bucket AND report the
    // unreadable ones as a run-level failure:
    //   remoteok      - real rows                                        -> ok
    //   remotive      - documented container present and empty           -> no-match
    //   arbeitnow     - wrong container key ({results: []})              -> error (parse)
    //   jobicy        - unreachable, definitive HTTP 403                  -> error (block)
    //   weworkremotely- document is not a feed at all                     -> error (parse)
    installRoutes([
      { urlPrefix: 'https://remoteok.com/api', body: REMOTEOK_WITH_CARDS },
      { urlPrefix: 'https://remotive.com/api/remote-jobs', body: REMOTIVE_EMPTY },
      { urlPrefix: 'https://www.arbeitnow.com/api/job-board-api', body: ARBEITNOW_BROKEN },
      { urlPrefix: 'https://jobicy.com/api/v2/remote-jobs', status: 403, body: 'forbidden' },
      { urlPrefix: 'https://weworkremotely.com/remote-jobs.rss', body: WWR_BROKEN },
      { urlPrefix: 'https://himalayas.app/jobs/rss', body: HIMALAYAS_EMPTY },
    ]);

    const { out, boardByName, urls, tool } = await runDiscovery({ queries: [QUERY] });

    // Every source really probed; nothing here is a vacuous pass.
    for (const [board, host] of Object.entries(BOARD_HOSTS)) {
      expect(urls.filter((u) => u.includes(host)).length).toBeGreaterThanOrEqual(1);
      expect(boardByName.get(board)).toBeDefined();
    }
    expect(boardByName.size).toBe(Object.keys(BOARD_HOSTS).length);

    // A source that returned real rows is ok, with the real count.
    expect(boardByName.get('remoteok')!.status).toBe('ok');
    expect(boardByName.get('remoteok')!.count).toBe(2);

    // A source that answered with the documented container present and empty is
    // no-match: a real zero, not a failure. This distinction is the whole point
    // of the ledger.
    expect(boardByName.get('remotive')!.status).toBe('no-match');
    expect(boardByName.get('remotive')!.count).toBe(0);

    // A source whose container key changed could NOT be read, so it is an error,
    // not a no-match and not a soft advisory. Reporting this as zero would be the
    // exact failure the ledger exists to prevent.
    expect(boardByName.get('arbeitnow')!.status).toBe('error');
    expect(boardByName.get('arbeitnow')!.count).toBe(0);
    expect(boardByName.get('arbeitnow')!.note).toMatch(/could not be read/);

    // A board that was never retrieved at all is also an error. A 404 from a
    // general board is not the pinned-ATS "board does not exist" case, so it must
    // not be laundered into no-match.
    //
    // The reason is asserted precisely because a 404 is NOT the same condition as
    // a block. These boards' search URLs are hardcoded in the skill, so a 404 means
    // the URL shape is gone and no question was ever asked of the board - a
    // permanent failure no retry will clear. Labelling it "blocked" would blame a
    // bot wall that did not happen and send an operator off chasing headers.
    // The RSS source that is no longer a feed at all: retrieved, unreadable.
    const rss = boardByName.get('weworkremotely')!;
    expect(rss.status).toBe('error');
    expect(rss.count).toBe(0);
    expect(rss.note).toMatch(/could not be read/);

    // An unreachable source is an error, named for what actually happened.
    const blocked = boardByName.get('jobicy')!;
    expect(blocked.status).toBe('error');
    expect(blocked.count).toBe(0);
    expect(blocked.note).toContain('could not be retrieved');
    expect(blocked.note).not.toContain('request failed or timed out');

    // Only the two rows from the one source that really answered are reported.
    expect(out.data!.total).toBe(2);
    expect(out.data!.listings).toHaveLength(2);
    for (const listing of out.data!.listings) {
      expect(String(listing.source)).toBe('remoteok');
    }

    // Run level: some sources answered and some could not be retrieved, so the run
    // is a PARTIAL answer that still reports its failures through success/status/
    // error instead of passing as a clean success.
    expect(out.success).toBe(true);
    expect(out.status).toBe('partial');
    expect(out.error).not.toBeNull();
    expect(typeof out.error).toBe('string');
    expect(out.error).toContain('3 of 6 sources could not be retrieved');
    expect(out.error).toContain('this run is PARTIAL');
    expect(out.error).toContain('it is not a complete answer about the job market');
    for (const board of ['arbeitnow', 'jobicy', 'weworkremotely']) {
      expect(out.error).toContain('feed:' + board);
    }
    // A source that answered is never named in the failure report.
    expect(out.error).not.toContain('feed:remoteok');
    expect(out.error).not.toContain('feed:remotive');

    // The machine-readable failure list carries exactly the unretrievable sources.
    expect(out.data!.failureCount).toBe(3);
    expect(out.data!.failures.map((f) => f.board).sort()).toEqual([
      'feed:arbeitnow',
      'feed:jobicy',
      'feed:weworkremotely',
    ]);
    // Himalayas answered (with nothing), so it is not among the failures.
    for (const failure of out.data!.failures) {
      expect(failure.status).toBe('error');
      expect(failure.note.length).toBeGreaterThan(0);
    }
    expect(out.data!.failures.map((f) => f.board)).not.toContain('feed:remoteok');
    expect(out.data!.failures.map((f) => f.board)).not.toContain('feed:remotive');

    // The present layer leads with a headed RETRIEVAL FAILURE block naming every
    // failed source, and keeps the no-match source out of it.
    expect(blockIds(out)).toContain('errors');
    const errors = presentBody(out, 'errors');
    expect(presentTitle(out, 'errors')).toContain('RETRIEVAL FAILURE: 3 sources could not be retrieved or read');
    expect(errors).toContain('[FAILED]');
    for (const board of ['arbeitnow', 'jobicy', 'weworkremotely']) {
      expect(errors).toContain('feed:' + board);
    }
    expect(errors).not.toContain('feed:remoteok');
    expect(errors).not.toContain('feed:remotive');

    // The "unverified" advisory state is gone for good: a source either answered or
    // this system could not read it, and says so as a failure.
    expect(out.present!.some((b) => b.id === 'unverified')).toBe(false);

    // The no-match source is still presented as a no-match, separately.
    const noMatch = presentBody(out, 'no-match');
    expect(noMatch).toContain('feed:remotive');
    expect(noMatch).not.toContain('feed:remoteok');
    expect(noMatch).not.toContain('feed:arbeitnow');

    // The summary repeats the run-level outcome rather than trailing off as a
    // successful search.
    expect(out.data!.note).toContain(out.error!);
    expect(out.data!.note).not.toContain('WARNING');

    expectSchemaValid(out, tool);
  }, 30000);
});
