import { Tool, SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { careerResultSchema } from '../career-contract';
import {
  runCareerJobDiscovery,
  resolveRunConfig,
  resolveQueries,
  resolveCompanies,
  resolvePortalConfig,
  resolveTierWants,
  resolvePinnedAndConfig,
  checkBlocked,
  buildFeedTasks,
  buildAtsConfigTasks,
  buildAtsProbeTask,
  mergeResults,
  normalizeListings,
  dedupeAndSort,
  categorizeBoards,
  persistResults,
  computeOutcome,
  buildListingLink,
  buildPresent,
  buildRunData,
} from './career-orchestrator';
import {
  CAREER_DEFAULT_USER_AGENT,
  MAX_REDIRECTS,
  MAX_RETRIES,
  NAMED_ENTITIES,
  REQUEST_TIMEOUT_MS,
  RETRYABLE_STATUS,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  asList,
  careerRuntimeConfig,
  configureCareerRuntime,
  decodeEntities,
  hostnameOf,
  isPlainObject,
  isPrivateHostname,
  matchesTenantHost,
  normalizeSalaryRange,
  numOr,
  originFromConfigUrl,
  parseSalaryText,
  retryDelayMs,
  safeSegment,
  sleep,
  slug,
  stableId,
  stripHtml,
  toEpochMs,
  toIsoOrNull,
  truncate,
} from './career-helpers';
import { fetchHtml, getJson, httpGet, httpRequest, postJson } from './career-http';
import { isUsableJob, makeJob } from './career-job-normalizer';
import {
  HTML_ATS_PROVIDERS,
  ATS_PROVIDER_IDS,
  ashbyProvider,
  bambooProvider,
  breezyProvider,
  greenhouseProvider,
  icimsProvider,
  icimsRow,
  jobviteProvider,
  leverProvider,
  oracleProvider,
  phenomProvider,
  pickArray,
  providerHttpOptions,
  providerMayClaim,
  recruiteeProvider,
  smartRecruitersProvider,
  successFactorsProvider,
  teamtailorProvider,
  workableProvider,
  workdayProvider,
} from './career-ats-providers';
import {
  FEED_PROVIDER_IDS,
  RSS_TAG_READERS,
  arbeitnowFeed,
  extractTag,
  himalayasFeed,
  jobicyFeed,
  parseRssItems,
  remotiveFeed,
  remoteOkFeed,
  splitCompanyTitle,
  unwrapCdata,
  wwrFeed,
} from './career-feed-providers';
import {
  loadPortalConfig,
  normalizeBoardEntry,
  normalizeCompanyEntry,
  portalsConfigPath,
  resolveProviderFor,
} from './career-portal-config';
import {
  collectResumeText,
  deriveCompaniesFromProfile,
  deriveKeywordsFromProfile,
  deriveQueriesFromProfile,
  loadCandidateProfile,
  roleTokens,
} from './career-targeting';
import {
  DEFAULT_MAX_PAGES,
  MAX_JOBS_PER_BOARD,
  MAX_PAGES_CAP,
  STOP_CAP,
  STOP_COMPLETE,
  STOP_FETCH_ERROR,
  STOP_PARSE_ERROR,
  atsFailureNote,
  collectAts,
  collectFeed,
  enrichDescriptions,
  resolveMaxPages,
  runCollectors,
} from './career-collector';
import {
  GENERAL_BOARD_NAMES,
  runGeneralBoards,
  searchLinkedIn,
  searchWellfound,
  summarizeBoard,
} from './career-general-boards';

const CAREER_BASE_CONFIG_SCHEMA: SchemaRecord = { type: 'object', properties: {} };

// career-job-discovery: finds real jobs and returns normalized listings.
//
// SOURCES, in the order they are consulted:
//
//   1. Company-agnostic public feeds (RemoteOK, Remotive, Arbeitnow, Jobicy,
//      We Work Remotely, Himalayas). Public, no-auth, structured. These need
//      no company name, so a search with nothing but a role works. This is the
//      tier that makes discovery possible without a target company.
//   2. Applicant Tracking Systems (Greenhouse, Lever, Ashby, Workday, iCIMS,
//      SmartRecruiters, BambooHR, Breezy, Jobvite, SuccessFactors, Oracle,
//      Recruitee, Teamtailor, Workable, Phenom). Also public, no-auth and
//      structured. These need a company, supplied by the caller, by
//      portals.json, or by probing the named company against each provider.
//   3. General search boards (LinkedIn, Wellfound, Indeed, Glassdoor, Monster).
//      These are HTML pages behind bot protection. They are consulted last, and
//      they are reported honestly: most are permanently blocked from a
//      datacenter IP and no amount of parsing changes that.
//
// Every run reports a per-source status derived from what actually happened:
// ok / no-match / error, where a retrieval failure is never reported as
// no-match and a source is never reported ok when nothing was extracted.
//
// TARGETING: with no queries and no companies, the skill derives its search
// terms from the stored profile — target roles, or the headline parsed out of
// the resume text.
//
// Returns { success, status, data: { listings, total, byBoard, failures, ... }, error }
//
// ---------------------------------------------------------------- modules
//
// The implementation lives in focused modules in this directory:
// career-helpers (utilities + runtime config), career-http (request
// primitive), career-job-normalizer (the Job shape), career-ats-providers,
// career-feed-providers (+ RSS parsing), career-portal-config (portals.json),
// career-targeting (profile-derived criteria), career-collector (page walks
// and enrichment), career-general-boards (LinkedIn/Wellfound scrapers), and
// career-orchestrator (runCareerJobDiscovery). This file keeps only the tool
// definition; its handler delegates to the orchestrator.
//
// The executor runs the handler as plain JavaScript in a spawned `node`
// child with no host module scope (see createDeclarativeCodeSkill), so
// imports alone would leave the sandbox with undefined names. The factory's
// `preamble` option closes that gap: below, the imported declarations are
// serialized into one source text — function declarations verbatim via
// Function.prototype.toString(), provider/feed objects property-by-property,
// data constants as JSON, sets as `new Set([...])` — in dependency order,
// and the factory emits it ahead of the handler in the sandboxed program.
// At runtime the imported functions are already transpiled JavaScript
// (ES2020 target), so their source text is valid in the child as-is.

const CAREER_JOB_DISCOVERY_INPUT = {
  type: 'object',
  properties: {
    queries: {
      ...SchemaProps.stringArray({ description: 'Job titles to search for, e.g. ["Chief Product Officer"]. Derived from the stored profile (target roles, or a headline parsed from the resume) when omitted.' }),
    },
    companies: {
      ...SchemaProps.stringArray({ description: 'Employers to read directly. Each is probed against every known ATS platform. Derived from the stored profile when omitted.' }),
    },
    locations: { ...SchemaProps.stringArray({ description: 'Preferred locations. Include "remote" to keep remote roles only.' }) },
    boardTokens: {
      type: 'object',
      description: 'Pin specific ATS board tokens, e.g. { "greenhouse": ["stripe"], "workday": ["acme"] }',
      properties: {
        greenhouse: { type: 'array', items: { type: 'string' } },
        lever: { type: 'array', items: { type: 'string' } },
        ashby: { type: 'array', items: { type: 'string' } },
      },
    },
    profileId: { ...SchemaProps.text({ description: 'Candidate profile to read for derived targeting. Defaults to "default".' }) },
    maxPerBoard: { ...SchemaProps.integer({ description: 'Maximum listings to keep per source.', default: 50 }) },
    maxPages: { ...SchemaProps.integer({ description: 'Maximum pages to read per paginating source.', default: 5 }) },
    detailLimit: { ...SchemaProps.integer({ description: 'Maximum per-posting detail fetches per source when enriching descriptions.', default: 20 }) },
    enrichDescriptions: { ...SchemaProps.boolean({ description: 'Fetch descriptions for sources whose list payload omits them. Default true.', default: true }) },
    minSalary: { ...SchemaProps.number({ description: 'Drop listings whose maximum salary is below this.' }) },
    maxSalary: { ...SchemaProps.number({ description: 'Drop listings whose minimum salary is above this.' }) },
    usePublicFeeds: { ...SchemaProps.boolean({ description: 'Consult the company-agnostic public feeds. Default true; these are the only tier that works without a company.', default: true }) },
    useAts: { ...SchemaProps.boolean({ description: 'Probe ATS platforms for named companies and read configured portals. Default true.', default: true }) },
    useGeneralBoards: { ...SchemaProps.boolean({ description: 'Also consult HTML job boards (LinkedIn, Wellfound). Default false: they are mostly blocked from a datacenter IP and add a permanent failure to every run.', default: false }) },
    collectorConcurrency: { ...SchemaProps.integer({ description: 'How many sources to read concurrently.', default: 4 }) },
    interRequestDelayMs: { ...SchemaProps.integer({ description: 'Delay between requests to the same source, for rate-limited hosts.' }) },
    requestTimeoutMs: { ...SchemaProps.integer({ description: 'Per-request timeout in milliseconds.' }) },
    requestRetries: { ...SchemaProps.integer({ description: 'Retries for a rate-limited or failing source.' }) },
    perSourceConcurrency: { ...SchemaProps.integer({ description: 'Concurrency for per-posting detail fetches.' }) },
  },
  required: [],
};

const CAREER_JOB_DISCOVERY_OUTPUT = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    status: { type: 'string', enum: ['ok', 'partial', 'no-match', 'failed', 'blocked'] },
    data: {
      type: 'object',
      properties: {
        listings: { type: 'array', items: { type: 'object' } },
        total: { type: 'number' },
        byBoard: { type: 'array', items: { type: 'object' } },
        failures: { type: 'array', items: { type: 'object' } },
        failureCount: { type: 'number' },
        targetedFrom: { type: ['string', 'null'] },
        queries: { type: 'array', items: { type: 'string' } },
        companies: { type: 'array', items: { type: 'string' } },
      },
    },
    error: { type: ['string', 'null'] },
  },
  required: ['success', 'status', 'data', 'error'],
};

// ------------------------------------------------------- sandbox preamble
//
// Serializes one imported function declaration into sandbox source. Written
// as a function declaration, the emitted text starts with `function`, which
// keeps sourceCode slices that key on `function <name>(` intact.
function serFn(fn: any): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

function serData(name: string, value: any): string {
  return 'const ' + name + ' = ' + JSON.stringify(value) + ';';
}

function serSet(name: string, value: Set<any>): string {
  return 'const ' + name + ' = new Set(' + JSON.stringify(Array.from(value)) + ');';
}

// Provider/feed/tag-reader objects: function properties verbatim, scalar and
// array properties as JSON.
function serObj(name: string, value: Record<string, any>): string {
  const parts = Object.entries(value).map(function (entry) {
    const key = entry[0];
    const v = entry[1];
    return JSON.stringify(key) + ': ' + (typeof v === 'function' ? String(v) : JSON.stringify(v));
  });
  return 'const ' + name + ' = {' + parts.join(', ') + '};';
}

const CAREER_JOB_DISCOVERY_PREAMBLE = [
  serData('NAMED_ENTITIES', NAMED_ENTITIES),
  serFn(asList),
  serFn(numOr),
  serFn(isPlainObject),
  serFn(decodeEntities),
  serFn(stripHtml),
  serFn(toEpochMs),
  serFn(toIsoOrNull),
  serFn(safeSegment),
  serFn(slug),
  serFn(stableId),
  serFn(truncate),
  serFn(parseSalaryText),
  serFn(normalizeSalaryRange),
  serData('CAREER_DEFAULT_USER_AGENT', CAREER_DEFAULT_USER_AGENT),
  serData('REQUEST_TIMEOUT_MS', REQUEST_TIMEOUT_MS),
  serData('MAX_RETRIES', MAX_RETRIES),
  serData('RETRY_BASE_DELAY_MS', RETRY_BASE_DELAY_MS),
  serData('RETRY_MAX_DELAY_MS', RETRY_MAX_DELAY_MS),
  serData('MAX_REDIRECTS', MAX_REDIRECTS),
  serData('careerRuntimeConfig', careerRuntimeConfig),
  serSet('RETRYABLE_STATUS', RETRYABLE_STATUS),
  serFn(configureCareerRuntime),
  serFn(sleep),
  serFn(retryDelayMs),
  serFn(hostnameOf),
  serFn(originFromConfigUrl),
  serFn(matchesTenantHost),
  serFn(isPrivateHostname),
  serFn(httpRequest),
  serFn(httpGet),
  serFn(getJson),
  serFn(fetchHtml),
  serFn(postJson),
  serFn(makeJob),
  serFn(isUsableJob),
  serFn(providerHttpOptions),
  serFn(providerMayClaim),
  serFn(pickArray),
  serObj('greenhouseProvider', greenhouseProvider),
  serObj('ashbyProvider', ashbyProvider),
  serObj('leverProvider', leverProvider),
  serObj('workdayProvider', workdayProvider),
  serObj('icimsProvider', icimsProvider),
  serObj('smartRecruitersProvider', smartRecruitersProvider),
  serObj('bambooProvider', bambooProvider),
  serObj('breezyProvider', breezyProvider),
  serObj('jobviteProvider', jobviteProvider),
  serObj('successFactorsProvider', successFactorsProvider),
  serObj('oracleProvider', oracleProvider),
  serObj('recruiteeProvider', recruiteeProvider),
  serObj('teamtailorProvider', teamtailorProvider),
  serObj('workableProvider', workableProvider),
  serObj('phenomProvider', phenomProvider),
  serFn(icimsRow),
  'const ATS_PROVIDERS = {"greenhouse": greenhouseProvider, "lever": leverProvider, "ashby": ashbyProvider, "workday": workdayProvider, "icims": icimsProvider, "smartrecruiters": smartRecruitersProvider, "bamboohr": bambooProvider, "breezy": breezyProvider, "jobvite": jobviteProvider, "successfactors": successFactorsProvider, "oracle": oracleProvider, "recruitee": recruiteeProvider, "teamtailor": teamtailorProvider, "workable": workableProvider, "phenom": phenomProvider};',
  serSet('HTML_ATS_PROVIDERS', HTML_ATS_PROVIDERS),
  serData('ATS_PROVIDER_IDS', ATS_PROVIDER_IDS),
  serObj('remoteOkFeed', remoteOkFeed),
  serObj('remotiveFeed', remotiveFeed),
  serObj('arbeitnowFeed', arbeitnowFeed),
  serObj('jobicyFeed', jobicyFeed),
  serObj('wwrFeed', wwrFeed),
  serObj('himalayasFeed', himalayasFeed),
  serFn(parseRssItems),
  serFn(unwrapCdata),
  serObj('RSS_TAG_READERS', RSS_TAG_READERS),
  serFn(extractTag),
  serFn(splitCompanyTitle),
  'const FEED_PROVIDERS = {"remoteok": remoteOkFeed, "remotive": remotiveFeed, "arbeitnow": arbeitnowFeed, "jobicy": jobicyFeed, "weworkremotely": wwrFeed, "himalayas": himalayasFeed};',
  serData('FEED_PROVIDER_IDS', FEED_PROVIDER_IDS),
  serFn(portalsConfigPath),
  serFn(loadPortalConfig),
  serFn(normalizeCompanyEntry),
  serFn(normalizeBoardEntry),
  serFn(resolveProviderFor),
  serFn(loadCandidateProfile),
  serFn(collectResumeText),
  serFn(roleTokens),
  serFn(deriveQueriesFromProfile),
  serFn(deriveCompaniesFromProfile),
  serFn(deriveKeywordsFromProfile),
  serData('DEFAULT_MAX_PAGES', DEFAULT_MAX_PAGES),
  serData('MAX_PAGES_CAP', MAX_PAGES_CAP),
  serData('MAX_JOBS_PER_BOARD', MAX_JOBS_PER_BOARD),
  serData('STOP_COMPLETE', STOP_COMPLETE),
  serData('STOP_CAP', STOP_CAP),
  serData('STOP_FETCH_ERROR', STOP_FETCH_ERROR),
  serData('STOP_PARSE_ERROR', STOP_PARSE_ERROR),
  serFn(resolveMaxPages),
  serFn(collectAts),
  serFn(enrichDescriptions),
  serFn(atsFailureNote),
  serFn(collectFeed),
  serFn(runCollectors),
  serFn(runGeneralBoards),
  serFn(summarizeBoard),
  serFn(searchLinkedIn),
  serFn(searchWellfound),
  'const GENERAL_BOARD_FNS = [searchLinkedIn, searchWellfound];',
  serData('GENERAL_BOARD_NAMES', GENERAL_BOARD_NAMES),
  serFn(resolveRunConfig),
  serFn(resolveQueries),
  serFn(resolveCompanies),
  serFn(resolvePortalConfig),
  serFn(resolveTierWants),
  serFn(resolvePinnedAndConfig),
  serFn(checkBlocked),
  serFn(buildFeedTasks),
  serFn(buildAtsConfigTasks),
  serFn(buildAtsProbeTask),
  serFn(mergeResults),
  serFn(normalizeListings),
  serFn(dedupeAndSort),
  serFn(categorizeBoards),
  serFn(persistResults),
  serFn(computeOutcome),
  serFn(buildListingLink),
  serFn(buildPresent),
  serFn(buildRunData),
  serFn(runCareerJobDiscovery),
].join('\n');

export const CAREER_JOB_DISCOVERY: Tool = createDeclarativeCodeSkill({
  id: 'career-job-discovery',
  name: 'Job Discovery',
  description: 'Finds real job listings from public, no-auth sources and returns normalized postings.',
  persistenceEnvVar: 'CAREER_HOME',
  configSchema: CAREER_BASE_CONFIG_SCHEMA,
  inputSchema: CAREER_JOB_DISCOVERY_INPUT,
  outputSchema: careerResultSchema(
    'Normalized job listings plus the per-source run ledger. Read data.listings for the postings and data.byBoard / data.failures for the outcome of every source consulted.'
  ) as unknown as SchemaRecord,
  triggers: [
    {
      kind: 'user',
      phrase_examples: ['Discover jobs', 'Find matching roles', 'Search for jobs', 'What jobs are open for me'],
    },
  ],
  domainKnowledge: 'Job board search & discovery operations across ATS systems, public feeds, and aggregator APIs.',
  isSkill: false,
  preamble: CAREER_JOB_DISCOVERY_PREAMBLE,
  manifest: {
    language: 'javascript',
    entrypoint: 'index.js',
    readsEnvironment: ['ASSISTANT_HOME', 'CAREER_PER_SOURCE_CONCURRENCY', 'CAREER_INTER_REQUEST_DELAY_MS'],
    // A discovery run reads many sources, paginates them, and can enrich each
    // posting with a detail request. The previous 30s default was shared with
    // every other code skill and could SIGKILL a legitimate multi-source sweep,
    // losing the whole run with an opaque timeout.
    timeoutMs: 240000,
  },

  handler: async function handler(input, ctx) {
    return runCareerJobDiscovery(input, ctx);
  },
});
