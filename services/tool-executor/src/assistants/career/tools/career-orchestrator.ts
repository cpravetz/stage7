// Main orchestration for career job discovery: resolves the search criteria
// (caller-supplied or derived from the stored profile), builds the tiered
// task list (public feeds, ATS boards/probes, general boards), normalizes
// and deduplicates the merged listings, persists them, and computes the
// run outcome and present blocks.
import { asList, configureCareerRuntime, numOr, slug } from './career-helpers';
import { ATS_PROVIDERS } from './career-ats-providers';
import { FEED_PROVIDER_IDS, FEED_PROVIDERS } from './career-feed-providers';
import { loadPortalConfig, normalizeBoardEntry, normalizeCompanyEntry, resolveProviderFor } from './career-portal-config';
import { deriveCompaniesFromProfile, deriveQueriesFromProfile, loadCandidateProfile, roleTokens } from './career-targeting';
import { collectAts, collectFeed, runCollectors } from './career-collector';
import { runGeneralBoards } from './career-general-boards';
import { isUsableJob } from './career-job-normalizer';

// ---------------------------------------------------------------- criteria

export function resolveRunConfig(input: any, ctx: any) {
  configureCareerRuntime(input, ctx.config);
  const companies = asList(input.companies || input.targetCompanies || input.company);
  const locations = asList(input.locations);
  const maxPerBoard = Math.max(1, numOr(input.maxPerBoard, 50));
  const enrich = input.enrichDescriptions !== false;
  const minSalary = numOr(input.minSalary, 0);
  const maxSalary = numOr(input.maxSalary, Infinity);
  const wantsRemote = locations.some(function (l) { return /remote/i.test(l); });
  const profileId = input.profileId || 'default';
  const portalsPath = ctx.store.getFilePath('portals');
  const profilePath = ctx.store.getFilePath('profiles/' + profileId);
  const maxPages = Math.max(1, numOr(input.maxPages, 5));
  const profile = loadCandidateProfile(input, ctx);
  return { companies, locations, maxPerBoard, enrich, minSalary, maxSalary, wantsRemote, profileId, portalsPath, profilePath, maxPages, profile };
}

export function resolveQueries(input: any, profile: any) {
  let queries = asList(input.queries || input.query);
  const targeting = [];
  if (!queries.length) {
    const derived = deriveQueriesFromProfile(profile);
    if (derived.queries.length) {
      queries = derived.queries;
      targeting.push('Search terms taken from ' + derived.from + ': ' + queries.join(', '));
    }
  }
  return { queries, targeting };
}

export function resolveCompanies(input: any, profile: any, companies: any[]) {
  let companyNames = companies;
  const targeting = [];
  if (!companyNames.length) {
    const derivedCompanies = deriveCompaniesFromProfile(profile);
    if (derivedCompanies.length) {
      companyNames = derivedCompanies.slice(0, 25);
      targeting.push('Companies taken from the stored profile (' + companyNames.length + '): ' + companyNames.slice(0, 8).join(', ') + (companyNames.length > 8 ? ', …' : ''));
    }
  }
  return { companyNames, targeting };
}

export function resolvePortalConfig(ctx: any) {
  const portalConfig = loadPortalConfig(ctx);
  const targeting = [];
  if (portalConfig.warning) targeting.push(portalConfig.warning);
  else if (portalConfig.tracked_companies.length || portalConfig.job_boards.length) {
    targeting.push('Portal config read from ' + portalConfig.source + ' (' + portalConfig.tracked_companies.length + ' tracked companies, ' + portalConfig.job_boards.length + ' job boards)');
  } else {
    targeting.push('No portals.json found; using the built-in public feed sources');
  }
  return { portalConfig, targeting };
}

export function resolveTierWants(input: any) {
  return {
    wantsFeeds: input.usePublicFeeds !== false,
    wantsAts: input.useAts !== false,
    wantsGeneral: input.useGeneralBoards === true,
  };
}

export function resolvePinnedAndConfig(input: any, portalConfig: any) {
  const explicitTokens = input.boardTokens && typeof input.boardTokens === 'object' ? input.boardTokens : {};
  const pinnedBoardTokens = [];
  for (const [ats, tokens] of Object.entries(explicitTokens)) {
    for (const t of asList(tokens)) pinnedBoardTokens.push({ name: t, company: t, token: t, provider: ats, pinned: true });
  }
  const configTrackedCompanies = portalConfig.tracked_companies.map(normalizeCompanyEntry).filter(Boolean);
  return { pinnedBoardTokens, configTrackedCompanies };
}

export function checkBlocked(queries: any[], companyNames: any[], pinnedBoardTokens: any[], configTrackedCompanies: any[], portalsPath: string, profilePath: string) {
  if (!queries.length && !companyNames.length && !pinnedBoardTokens.length && !configTrackedCompanies.length) {
    return {
      success: false,
      status: 'blocked',
      data: null,
      error: 'Nothing to search. Supply "queries" (job titles), or "companies", or configure employers in ' + portalsPath + ', or set up a candidate profile at ' + profilePath + ' with preferences.targetRoles and resume text so the search can be derived from it.',
      present: [{
        id: 'discovery-blocked', title: 'Nothing to search', kind: 'text',
        body: 'Discovery could not run because there was no search criterion and nothing in the stored profile to derive one from.\n\nProvide any one of:\n  - queries: job titles to search for\n  - companies: employers to read their ATS board\n  - tracked_companies in ' + portalsPath + '\n  - a profile at ' + profilePath + ' with preferences.targetRoles and resume text\n\nCompany-agnostic public feeds (RemoteOK, Remotive, Arbeitnow, Jobicy, We Work Remotely, Himalayas) need only a role, not a company.',
      }],
    };;
  }
  return null;
}

// ---------------------------------------------------------------- task list

export function buildFeedTasks(portalConfig: any, wantsFeeds: boolean, maxPages: number, maxPerBoard: number) {
  const tasks = [];
  if (wantsFeeds) {
    const configuredBoards = portalConfig.job_boards.map(normalizeBoardEntry).filter(Boolean);
    const wantedIds = configuredBoards.length ? configuredBoards.map(function (b: any) { return b.id; }) : FEED_PROVIDER_IDS;
    const configById: Record<string, any> = {};
    for (const b of configuredBoards) configById[b.id] = b;
    for (const id of wantedIds) {
      const feed = FEED_PROVIDERS[id];
      if (!feed) continue;
      tasks.push({
        label: 'feed:' + id,
        run: async function () { return await collectFeed(feed, { maxPages: maxPages, maxPerBoard: maxPerBoard }); },
      });
    }
  }
  return tasks;
}

export function buildAtsConfigTasks(wantsAts: boolean, pinnedEntries: any[], configEntries: any[], ctx: any, maxPerBoard: number, enrich: boolean, input: any) {
  const tasks = [];
  if (wantsAts) {
    for (const entry of pinnedEntries.concat(configEntries)) {
      const resolved = resolveProviderFor(entry, ctx);
      if (!resolved.provider) {
        tasks.push({
          label: 'ats:' + (entry.name || entry.token) + ':uncovered',
          run: async function () {
            return { jobs: [], status: 'error', count: 0, pages: 0, note: resolved.reason + '. Add an explicit "provider" field to this entry in portals.json.' };
          },
        });
        continue;
      }
      const provider = resolved.provider;
      tasks.push({
        label: 'ats:' + provider.id + ':' + (entry.name || entry.token),
        run: async function () { return await collectAts(provider, entry, { maxPerBoard: maxPerBoard, enrich: enrich, pinned: entry.pinned === true, detailLimit: numOr(input.detailLimit, 20) }); },
      });
    }
  }
  return tasks;
}

export function buildAtsProbeTask(wantsAts: boolean, companyNames: any[], maxPerBoard: number) {
  if (!wantsAts || !companyNames.length) return null;
  const PROBE_ORDER = ['greenhouse', 'ashby', 'lever', 'workday', 'icims', 'smartrecruiters', 'bamboohr', 'breezy', 'recruitee', 'teamtailor', 'successfactors', 'oracle'];
  return {
    label: 'ats-probe:' + companyNames.length + '-compan' + (companyNames.length === 1 ? 'y' : 'ies'),
    run: async function () {
      const jobs = [];
      const ledger = [];
      let covered = 0;
      for (const company of companyNames) {
        const token = slug(company);
        if (!token) continue;
        let found = false;
        for (const providerId of PROBE_ORDER) {
          const provider = ATS_PROVIDERS[providerId];
          if (!provider) continue;
          const entry = { name: company, company: company, token: token };
          let outcome;
          try {
            outcome = await collectAts(provider, entry, { maxPerBoard: Math.min(maxPerBoard, 25), enrich: false, probeOnly: true });
          } catch (e: any) {
            outcome = { jobs: [], status: 'error', count: 0, pages: 0, note: provider.id + ': probe raised ' + (e && e.message ? e.message : String(e)) };
          }
          if (outcome.jobs && outcome.jobs.length) {
            for (const j of outcome.jobs) jobs.push(j);
            ledger.push({ board: 'ats:' + provider.id + ':' + company, status: 'ok', count: outcome.count, note: outcome.note });
            found = true;
            covered++;
            break;
          }
          if (outcome.note && outcome.status === 'no-match') {
            ledger.push({ board: 'ats:' + provider.id + ':' + company, status: 'no-match', count: 0, note: outcome.note });
          }
        }
        if (!found) {
          ledger.push({
            board: 'ats:none:' + company,
            status: 'no-match',
            count: 0,
            note: 'None of the ' + PROBE_ORDER.length + ' known ATS platforms published a board for "' + company + '". This says nothing about whether the company is hiring \u2014 add its careers_url to portals.json to read it directly.',
          });
        }
      }
      return {
        jobs: jobs,
        status: jobs.length ? 'ok' : 'no-match',
        count: jobs.length,
        note: 'Probed ' + companyNames.length + ' named compan' + (companyNames.length === 1 ? 'y' : 'ies') + ' against ' + PROBE_ORDER.length + ' ATS platforms; ' + covered + ' returned a board.',
        ledger: ledger,
      };
    },
  };
}

export function mergeResults(ranCollectors: any, generalBoards: any) {
  const byBoard = generalBoards.ledger || [];
  for (const entry of ranCollectors.ledger) {
    byBoard.push({ board: entry.board, status: entry.status, count: entry.count, note: entry.note });
    for (const sub of entry.subLedger || []) byBoard.push(sub);
  }
  const listings = ranCollectors.jobs.concat(generalBoards.jobs || []);
  return { byBoard, listings };
}

// ---------------------------------------------------------------- normalize

export function normalizeListings(listings: any[], minSalary: number, maxSalary: number, wantsRemote: boolean, queries: any[]) {
  const seenIds = new Set();
  listings = listings.filter(function (l) {
    if (!isUsableJob(l)) return false;
    if (seenIds.has(l.id)) return false;
    seenIds.add(l.id);
    return true;
  });

  listings = listings.filter(function (l) {
    if (!l.salary || l.salary.min == null) return true;
    if (l.salary.max != null && l.salary.max < minSalary) return false;
    if (l.salary.min > maxSalary) return false;
    return true;
  });

  if (wantsRemote) {
    listings = listings.filter(function (l) { return l.remote || /remote/i.test(l.location || ''); });
  }

  if (queries.length) {
    const terms = [];
    for (const q of queries) {
      for (const t of roleTokens(q)) terms.push(t);
    }
    const uniqueTerms = [...new Set(terms)];
    if (uniqueTerms.length) {
      listings = listings.filter(function (l) {
        const hay = [l.title, l.company, l.department, l.employmentType, l.location, (l.description || '').slice(0, 2000)]
          .filter(Boolean).join(' ').toLowerCase();
        const tokens = hay.split(/[^a-z0-9+#.]+/).filter(Boolean);
        return uniqueTerms.some(function (t) {
          for (const token of tokens) {
            if (token.startsWith(t)) return true;
          }
          return false;
        });
      });
    }
  }

  return listings;
}

export function dedupeAndSort(listings: any[]) {
  const byKey = new Map();
  for (const l of listings) {
    const key = (l.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + '|' + (l.company || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, Object.assign({}, l, { sources: [l.source] }));
      continue;
    }
    const sources = (existing.sources || []).concat(l.source ? [l.source] : []);
    const better = (l.description && l.description.length > (existing.description || '').length) || (!existing.salary && l.salary) ? l : existing;
    byKey.set(key, Object.assign({}, better, { sources: [...new Set(sources)] }));
  }
  listings = [...byKey.values()];
  listings.sort(function (a, b) {
    const sa = a.salary && a.salary.max ? a.salary.max : 0;
    const sb = b.salary && b.salary.max ? b.salary.max : 0;
    if (sa !== sb) return sb - sa;
    return (a.title || '').localeCompare(b.title || '');
  });
  return listings;
}

export function categorizeBoards(byBoard: any[]) {
  const okBoards = byBoard.filter(function (b: any) { return b.status === 'ok'; });
  const noMatchBoards = byBoard.filter(function (b: any) { return b.status === 'no-match'; });
  const failures = byBoard.filter(function (b: any) { return b.status === 'error'; });
  const failureSummary = failures.length
    ? failures.length + ' of ' + byBoard.length + ' source' + (byBoard.length === 1 ? '' : 's') +
      ' could not be retrieved: ' + failures.map(function (b: any) { return b.board; }).join(', ') +
      '. Those sources were never read, so this run is PARTIAL \u2014 it is not a complete answer about the job market.'
    : null;
  return { okBoards, noMatchBoards, failures, failureSummary };
}

// ---------------------------------------------------------------- persist

export function persistResults(ctx: any, listings: any[], byBoard: any[], failures: any[]) {
  const existingListings = (function () {
    const parsed = ctx.store.load('listings/default', null);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.listings)) return parsed.listings;
    return [];
  })();
  const mergedListings = existingListings.slice();
  for (const listing of listings) {
    const idx = mergedListings.findIndex((m: any) => m.id === listing.id);
    if (idx >= 0) mergedListings[idx] = Object.assign({}, mergedListings[idx], listing);
    else mergedListings.push(listing);
  }
  ctx.store.save('listings/default', mergedListings);
  ctx.store.save('listings/discovery-ledger', {
    byBoard: byBoard,
    failures: failures.map(function (b: any) { return { board: b.board, status: b.status, note: b.note }; }),
    failureCount: failures.length,
    generatedAt: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------- outcome

export function computeOutcome(byBoard: any[], okBoards: any[], noMatchBoards: any[], failures: any[], listings: any[], failureSummary: string | null) {
  const consulted = byBoard.length;
  const answered = okBoards.length + noMatchBoards.length;
  let runSuccess = true;
  let runStatus = 'ok';
  let runError = null;

  if (consulted === 0) {
    runSuccess = false;
    runStatus = 'failed';
    runError = 'JOB DISCOVERY FAILED. No source was consulted: every source this build knows about was disabled by configuration.';
  } else if (answered === 0) {
    runSuccess = false;
    runStatus = 'failed';
    runError = 'JOB DISCOVERY FAILED. All ' + consulted + ' source' + (consulted === 1 ? '' : 's') +
      ' this run tried could not be retrieved or read: ' + failures.map(function (b: any) { return b.board; }).join(', ') +
      '. No job board was successfully searched, so this run produced no answer at all about the job market \u2014 it did not determine that no jobs exist. Every failure is listed under "Retrieval failures" below.';
  } else if (failures.length > 0) {
    runStatus = 'partial';
    runError = failureSummary;
  } else if (!listings.length) {
    runStatus = 'no-match';
  }

  return { runSuccess, runStatus, runError, consulted, answered };
}

// ---------------------------------------------------------------- present

export function buildListingLink(job: any) {
  if (!job) return null;
  const url = String(job.applyUrl || job.sourceUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const title = String(job.title || '').trim();
  if (!title) return null;
  const company = String(job.company || '').trim();
  const detail = [job.location, job.source].filter(Boolean).join(' · ');
  return { label: company ? title + ' — ' + company : title, url: url, detail: detail || undefined };
}

export function buildPresent(params: any) {
  const { consulted, okBoards, noMatchBoards, failures, listings, queries, companyNames, targeting, runStatus, runError, answered } = params;
  const present = [];

  present.push({
    id: 'discovery-summary',
    title: 'Search summary',
    kind: 'text',
    body: [
      'Sources consulted: ' + consulted + ' (' + okBoards.length + ' answered with listings, ' + noMatchBoards.length + ' answered with none, ' + failures.length + ' could not be read)',
      queries.length ? 'Titles searched: ' + queries.join(', ') : 'Titles searched: none (filtered by company only)',
      companyNames.length ? 'Companies: ' + companyNames.join(', ') : 'Companies: none — searched company-agnostic public feeds',
      'Listings found: ' + listings.length,
    ].join('\n'),
  });

  const LISTING_LINK_CAP = 200;
  if (listings.length) {
    const links = listings.map(buildListingLink).filter(Boolean);
    if (links.length) {
      const shown = links.slice(0, LISTING_LINK_CAP);
      present.push({
        id: 'listings',
        title: 'Job postings (' + links.length + ')',
        kind: 'text',
        body: shown.length < links.length
          ? 'Showing the first ' + shown.length + ' of ' + links.length + ' postings. The full set is in data.listings.'
          : 'Every posting this search found, linked to the posting itself. Each opens in a new tab.',
        links: shown,
      });
    }
  }

  if (targeting.length) {
    present.push({ id: 'discovery-targeting', title: 'How this search was targeted', kind: 'text', body: targeting.join('\n') });
  }
  if (okBoards.length) {
    present.push({
      id: 'sources', title: 'Sources that returned listings', kind: 'text',
      body: okBoards.map(function (b: any) { return '  [OK] ' + b.board + ' \u2014 ' + b.count + ' listing' + (b.count === 1 ? '' : 's') + (b.note ? '\n       ' + b.note : ''); }).join('\n'),
    });
  }
  if (noMatchBoards.length) {
    present.push({
      id: 'no-match', title: 'Sources read that had no matching listings', kind: 'text',
      body: noMatchBoards.map(function (b: any) { return '  [EMPTY] ' + b.board + (b.note ? ' \u2014 ' + b.note : ''); }).join('\n'),
    });
  }
  if (failures.length) {
    present.push({
      id: 'errors', title: 'RETRIEVAL FAILURE: ' + failures.length + ' source' + (failures.length === 1 ? '' : 's') + ' could not be retrieved or read', kind: 'text',
      body: failures.map(function (b: any) { return '  [FAILED] ' + b.board + ' \u2014 ' + (b.note || ''); }).join('\n\n'),
    });
  }
  if (!listings.length && answered > 0) {
    const note = 'No listings matched. All ' + noMatchBoards.length + ' board' + (noMatchBoards.length === 1 ? '' : 's') +
      ' checked were conclusively consulted and found no matches for these filters.';
    present.push({ id: 'listings', title: 'No matching listings', kind: 'text', body: note });
  }

  if (runError) {
    present.unshift({ id: 'failure', title: runStatus === 'partial' ? 'PARTIAL RESULT' : (runStatus === 'failed' ? 'JOB DISCOVERY FAILED' : 'Discovery could not run'), kind: 'text', body: runError });
  }

  return present;
}

// ---------------------------------------------------------------- run data

export function buildRunData(listings: any[], byBoard: any[], failures: any[], targeting: string[], queries: any[], companyNames: any[], runError: any, runStatus: string, okBoards: any[], consulted: number, answered: number) {
  return {
    listings: listings,
    total: listings.length,
    byBoard: byBoard,
    failures: failures.map(function (b: any) { return { board: b.board, status: b.status, note: b.note }; }),
    failureCount: failures.length,
    targetedFrom: targeting.join('; ') || null,
    queries: queries,
    companies: companyNames,
    note: runError || (listings.length
      ? 'Found ' + listings.length + ' listing' + (listings.length === 1 ? '' : 's') + ' across ' + okBoards.length + ' source' + (okBoards.length === 1 ? '' : 's') + ' that answered (' + consulted + ' consulted)'
      : (answered > 0
        ? 'Read ' + answered + ' source' + (answered === 1 ? '' : 's') + ' successfully and found no matches'
        : 'Discovery ran but returned no matching roles')),
  };
}

// ---------------------------------------------------------------- coordinator

export async function runCareerJobDiscovery(input: any, ctx: any) {
  const cfg = resolveRunConfig(input, ctx);
  const queries = resolveQueries(input, cfg.profile);
  const companies = resolveCompanies(input, cfg.profile, cfg.companies);
  const portalConfig = resolvePortalConfig(ctx);
  const tiers = resolveTierWants(input);
  const pinned = resolvePinnedAndConfig(input, portalConfig.portalConfig);

  const blocked = checkBlocked(queries.queries, companies.companyNames, pinned.pinnedBoardTokens, pinned.configTrackedCompanies, cfg.portalsPath, cfg.profilePath);
  if (blocked) return blocked;

  const tasks = [];
  tasks.push(...buildFeedTasks(portalConfig.portalConfig, tiers.wantsFeeds, cfg.maxPages, cfg.maxPerBoard));
  tasks.push(...buildAtsConfigTasks(tiers.wantsAts, pinned.pinnedBoardTokens, pinned.configTrackedCompanies, ctx, cfg.maxPerBoard, cfg.enrich, input));
  const probeTask = buildAtsProbeTask(tiers.wantsAts, companies.companyNames, cfg.maxPerBoard);
  if (probeTask) tasks.push(probeTask);

  const generalBoards = tiers.wantsGeneral ? await runGeneralBoards(queries.queries, cfg.locations.length ? cfg.locations[0] : '') : { jobs: [], ledger: [] };
  const ranCollectors = await runCollectors(tasks, Math.max(1, numOr(input.collectorConcurrency, 4)));
  const { byBoard, listings } = mergeResults(ranCollectors, generalBoards);
  const filtered = normalizeListings(listings, cfg.minSalary, cfg.maxSalary, cfg.wantsRemote, queries.queries);
  const deduped = dedupeAndSort(filtered);
  const { okBoards, noMatchBoards, failures, failureSummary } = categorizeBoards(byBoard);
  await persistResults(ctx, deduped, byBoard, failures);
  const targeting = queries.targeting.concat(companies.targeting.concat(portalConfig.targeting));
  const { runSuccess, runStatus, runError, consulted, answered } = computeOutcome(byBoard, okBoards, noMatchBoards, failures, deduped, failureSummary);
  const present = buildPresent({ consulted, okBoards, noMatchBoards, failures, listings: deduped, queries: queries.queries, companyNames: companies.companyNames, targeting, runStatus, runError, answered });
  return {
    success: runSuccess,
    status: runStatus,
    data: buildRunData(deduped, byBoard, failures, targeting, queries.queries, companies.companyNames, runError, runStatus, okBoards, consulted, answered),
    error: runError,
    present: present,
  };;
}
