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

export async function runCareerJobDiscovery(input: any, ctx: any) {
  configureCareerRuntime(input, ctx.config);
  const companies = asList(input.companies || input.targetCompanies || input.company);
  const locations = asList(input.locations);
  const explicitTokens = input.boardTokens && typeof input.boardTokens === 'object' ? input.boardTokens : {};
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

  // ---- resolve the search criteria, falling back to the stored profile -------
  //
  // This is the fix for "discover jobs regardless of company": a run with no
  // companies still searches, because the public feed tier does not need one. A
  // run with no queries either uses the profile's target roles or parses a
  // headline out of the resume.
  let queries = asList(input.queries || input.query);
  const targeting = [];
  if (!queries.length) {
    const derived = deriveQueriesFromProfile(profile);
    if (derived.queries.length) {
      queries = derived.queries;
      targeting.push('Search terms taken from ' + derived.from + ': ' + queries.join(', '));
    }
  }

  // Companies: caller first, then profile preferences, then resume employers.
  let companyNames = companies;
  if (!companyNames.length) {
    const derivedCompanies = deriveCompaniesFromProfile(profile);
    if (derivedCompanies.length) {
      companyNames = derivedCompanies.slice(0, 25);
      targeting.push('Companies taken from the stored profile (' + companyNames.length + '): ' + companyNames.slice(0, 8).join(', ') + (companyNames.length > 8 ? ', …' : ''));
    }
  }

  const portalConfig = loadPortalConfig(ctx);
  if (portalConfig.warning) targeting.push(portalConfig.warning);
  else if (portalConfig.tracked_companies.length || portalConfig.job_boards.length) {
    targeting.push('Portal config read from ' + portalConfig.source + ' (' + portalConfig.tracked_companies.length + ' tracked companies, ' + portalConfig.job_boards.length + ' job boards)');
  } else {
    targeting.push('No portals.json found; using the built-in public feed sources');
  }

  const wantsFeeds = input.usePublicFeeds !== false;
  const wantsAts = input.useAts !== false;
  const wantsGeneral = input.useGeneralBoards === true;

  // A pinned board token or a configured portal is itself a search criterion: it
  // names a source to read whether or not the caller named any query or company.
  const pinnedBoardTokens = [];
  for (const [ats, tokens] of Object.entries(explicitTokens)) {
    for (const t of asList(tokens)) pinnedBoardTokens.push({ name: t, company: t, token: t, provider: ats, pinned: true });
  }
  const configTrackedCompanies = portalConfig.tracked_companies.map(normalizeCompanyEntry).filter(Boolean);

  if (!queries.length && !companyNames.length && !pinnedBoardTokens.length && !configTrackedCompanies.length) {
    // Nothing to search and nothing to derive. This is a blocked run, and saying
    // so is the honest answer \u2014 not an empty result.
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

  // ---------------------------------------------------------------- task list

  const tasks = [];

  // Tier 1: company-agnostic public feeds. Enabled by default because this is
  // the only tier that works with no company, which is the common case.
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

  // Tier 2: ATS providers.
  //
  // Three ways an entry arrives, in priority order:
  //   a) explicit boardTokens pinned by the caller
  //   b) entries from portals.json
  //   c) a probe of each named company against every provider
  //
  // (c) is no longer gated behind the caller supplying companies: with no
  // companies, the ATS tier simply contributes nothing and the feed tier carries
  // the run. The previous gate made a query-only run skip ATS entirely.
  const pinnedEntries = pinnedBoardTokens;

  const configEntries = configTrackedCompanies;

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

  // Tier 2c: probe each named company against every provider. Each provider is
  // tried and the first that yields listings wins for that company, so a company
  // on Greenhouse does not also get probed against Lever.
  if (wantsAts && companyNames.length) {
    const PROBE_ORDER = ['greenhouse', 'ashby', 'lever', 'workday', 'icims', 'smartrecruiters', 'bamboohr', 'breezy', 'recruitee', 'teamtailor', 'successfactors', 'oracle'];
    tasks.push({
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
            // A 404 means "not on this ATS", which is a real answer for a probe
            // and must not be reported as a retrieval failure.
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
    });
  }

  // ---------------------------------------------------------------- general boards

  const generalBoards = wantsGeneral ? await runGeneralBoards(queries, locations.length ? locations[0] : '') : { jobs: [], ledger: [] };

  const ranCollectors = await runCollectors(tasks, Math.max(1, numOr(input.collectorConcurrency, 4)));

  // Merge in the per-source detail each collector may have produced (the ATS
  // probe reports one aggregate entry plus a sub-ledger per company).
  let byBoard = generalBoards.ledger || [];
  for (const entry of ranCollectors.ledger) {
    byBoard.push({ board: entry.board, status: entry.status, count: entry.count, note: entry.note });
    for (const sub of entry.subLedger || []) byBoard.push(sub);
  }
  let listings = ranCollectors.jobs.concat(generalBoards.jobs || []);

  // ---------------------------------------------------------------- normalize

  const seenIds = new Set();
  listings = listings.filter(function (l) {
    if (!isUsableJob(l)) return false;
    if (seenIds.has(l.id)) return false;
    seenIds.add(l.id);
    return true;
  });

  // Salary filter, only where the source actually published salary. A listing
  // with no salary data is not filtered out \u2014 it is unknown, not out of range.
  listings = listings.filter(function (l) {
    if (!l.salary || l.salary.min == null) return true;
    if (l.salary.max != null && l.salary.max < minSalary) return false;
    if (l.salary.min > maxSalary) return false;
    return true;
  });

  if (wantsRemote) {
    listings = listings.filter(function (l) { return l.remote || /remote/i.test(l.location || ''); });
  }

  // Query filter. A term must match on a word boundary rather than as a
  // substring: "ai" otherwise matches "maintain", and one common substring match
  // is what silently admitted every unrelated listing.
  if (queries.length) {
    const terms = [];
    for (const q of queries) {
      for (const t of roleTokens(q)) terms.push(t);
    }
    const uniqueTerms = [...new Set(terms)];
    if (uniqueTerms.length) {
      // Whole-word matching, not substring. "ai" as a substring also matches
      // "maintain" and "email", which is how an unrelated listing gets admitted.
      // Comparing tokens avoids building a RegExp from a variable, which the
      // enclosing template literal could corrupt.
      listings = listings.filter(function (l) {
        const hay = [l.title, l.company, l.department, l.employmentType, l.location, (l.description || '').slice(0, 2000)]
          .filter(Boolean).join(' ').toLowerCase();
        const tokens = hay.split(/[^a-z0-9+#.]+/).filter(Boolean);
        return uniqueTerms.some(function (t) {
          for (const token of tokens) {
            // Token-prefix, not equality: "engineering" is an engineering role,
            // and titles are full of the derived forms (engineering manager,
            // engineer, engineers). Equality dropped every one of them. This is
            // still not a substring test, so "ai" cannot match "maintain".
            if (token.startsWith(t)) return true;
          }
          return false;
        });
      });
    }
  }

  // Deduplicate across sources on title+company, keeping the row with the most
  // information (the one with a description and a salary) and recording every
  // source it was seen on.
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

  const okBoards = byBoard.filter(function (b) { return b.status === 'ok'; });
  const noMatchBoards = byBoard.filter(function (b) { return b.status === 'no-match'; });
  // Sources that could not be retrieved, or could not be read once retrieved.
  // Every one of these is a failure of this system. They are never folded into
  // "no matches" and never softened into an advisory on a passing run.
  const failures = byBoard.filter(function (b) { return b.status === 'error'; });
  const failureSummary = failures.length
    ? failures.length + ' of ' + byBoard.length + ' source' + (byBoard.length === 1 ? '' : 's') +
      ' could not be retrieved: ' + failures.map(function (b) { return b.board; }).join(', ') +
      '. Those sources were never read, so this run is PARTIAL \u2014 it is not a complete answer about the job market.'
    : null;

  // ---------------------------------------------------------------- persist
  //
  // The store is a reconciled ARRAY of listing records (audit 2 F2). The old
  // object envelope { listings, byBoard, failures, ... } was written verbatim
  // (reconcile: false), so a discovery run and a ranking run saving
  // concurrently silently dropped each other's records. An array save
  // reconciles by record id with real `_rev` conflict detection; the per-run
  // ledger (byBoard / failures) moves beside it under its own key.
  //
  // Read-through: a store still carrying the old envelope (or a bare array
  // from an even older write) is merged rather than replaced, so listings
  // earlier runs discovered survive the shape conversion. Nothing prunes the
  // merged store yet — audit 2 F5 tracks that separately.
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
    failures: failures.map(function (b) { return { board: b.board, status: b.status, note: b.note }; }),
    failureCount: failures.length,
    generatedAt: new Date().toISOString(),
  });


  // ---------------------------------------------------------------- outcome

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
      ' this run tried could not be retrieved or read: ' + failures.map(function (b) { return b.board; }).join(', ') +
      '. No job board was successfully searched, so this run produced no answer at all about the job market \u2014 it did not determine that no jobs exist. Every failure is listed under "Retrieval failures" below.';
  } else if (failures.length > 0) {
    runStatus = 'partial';
    runError = failureSummary;
  } else if (!listings.length) {
    runStatus = 'no-match';
  }

  const present = [];

  // Sources consulted, and how.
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

  // Every posting, not just the number of them.
  //
  // The summary above states how many listings were found; on its own that number is not
  // a result the user can do anything with. Each listing is emitted as a link to the
  // posting it came from, so the postings themselves are the output rather than a tally
  // of postings the user is then expected to go and find elsewhere.
  const LISTING_LINK_CAP = 200;

  function listingLink(job: any) {
    if (!job) return null;
    const url = String(job.applyUrl || job.sourceUrl || '').trim();
    // Only http(s). A link is rendered as an anchor, so a javascript: or data: URL from a
    // scraped board would be an injection vector, not a posting.
    if (!/^https?:\/\//i.test(url)) return null;
    const title = String(job.title || '').trim();
    if (!title) return null;
    const company = String(job.company || '').trim();
    const detail = [job.location, job.source].filter(Boolean).join(' · ');
    return { label: company ? title + ' — ' + company : title, url: url, detail: detail || undefined };
  }

  if (listings.length) {
    // Distinct id from the zero-result block further down, which only ever runs when
    // there are no listings at all, so the two can never both be present.
    const links = listings.map(listingLink).filter(Boolean);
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


  // How the search criteria were arrived at. The user asked for searches derived
  // from their resume; this says explicitly when that happened.
  if (targeting.length) {
    present.push({ id: 'discovery-targeting', title: 'How this search was targeted', kind: 'text', body: targeting.join('\n') });
  }

  if (okBoards.length) {
    present.push({
      id: 'sources', title: 'Sources that returned listings', kind: 'text',
      body: okBoards.map(function (b) { return '  [OK] ' + b.board + ' \u2014 ' + b.count + ' listing' + (b.count === 1 ? '' : 's') + (b.note ? '\n       ' + b.note : ''); }).join('\n'),
    });
  }
  if (noMatchBoards.length) {
    present.push({
      id: 'no-match', title: 'Sources read that had no matching listings', kind: 'text',
      body: noMatchBoards.map(function (b) { return '  [EMPTY] ' + b.board + (b.note ? ' \u2014 ' + b.note : ''); }).join('\n'),
    });
  }
  if (failures.length) {
    present.push({
      id: 'errors', title: 'RETRIEVAL FAILURE: ' + failures.length + ' source' + (failures.length === 1 ? '' : 's') + ' could not be retrieved or read', kind: 'text',
      body: failures.map(function (b) { return '  [FAILED] ' + b.board + ' \u2014 ' + (b.note || ''); }).join('\n\n'),
    });
  }

  if (!listings.length && answered > 0) {
    const note = 'No listings matched. All ' + noMatchBoards.length + ' board' + (noMatchBoards.length === 1 ? '' : 's') +
      ' checked were conclusively consulted and found no matches for these filters.';
    // Distinct id from the per-source no-match block above, which already owns
    // 'no-match'; a caller keying on the id must not get the wrong one.
    present.push({ id: 'listings', title: 'No matching listings', kind: 'text', body: note });
  }

  if (runError) {
    present.unshift({ id: 'failure', title: runStatus === 'partial' ? 'PARTIAL RESULT' : (runStatus === 'failed' ? 'JOB DISCOVERY FAILED' : 'Discovery could not run'), kind: 'text', body: runError });
  }

  return {
    success: runSuccess,
    status: runStatus,
    data: {
      listings: listings,
      total: listings.length,
      byBoard: byBoard,
      failures: failures.map(function (b) { return { board: b.board, status: b.status, note: b.note }; }),
      failureCount: failures.length,
      targetedFrom: targeting.join('; ') || null,
      queries: queries,
      companies: companyNames,
      // A one-line run summary. career-job-discovery-fit-ranking reads this to
      // explain a run, so it carries the outcome rather than only the counts.
      note: runError || (listings.length
        ? 'Found ' + listings.length + ' listing' + (listings.length === 1 ? '' : 's') + ' across ' + okBoards.length + ' source' + (okBoards.length === 1 ? '' : 's') + ' that answered (' + consulted + ' consulted)'
        : (answered > 0
          ? 'Read ' + answered + ' source' + (answered === 1 ? '' : 's') + ' successfully and found no matches'
          : 'Discovery ran but returned no matching roles')),
    },
    error: runError,
    present: present,
  };;
}
