// General HTML job-board scrapers for career job discovery (LinkedIn,
// Wellfound). Consulted only when explicitly requested; each reports
// honestly whether its page was fetched and whether its markup was
// recognised, so a bot wall is never reported as an empty board.
import { decodeEntities, stableId, stripHtml } from './career-helpers';
import { fetchHtml } from './career-http';
import { isUsableJob, makeJob } from './career-job-normalizer';

// ---------------------------------------------------------------- general boards
//
// HTML search pages behind bot protection. Consulted only when explicitly
// requested (useGeneralBoards), because most of them are permanently blocked
// from a datacenter IP and the honest report of that block is more noise than
// signal on an every-run basis.
//
// The parser for each is deliberately stricter than it was: a page with no
// listing signal at all is a broken source, not an empty board. The previous
// shellRe included <article, which matches almost any page, so a total markup
// change reported itself as "no matching roles".
export async function runGeneralBoards(queryList: any, location: any) {
  const jobs: any[] = [];
  const attempts: Record<string, any> = {};
  for (const name of GENERAL_BOARD_NAMES) attempts[name] = [];
  if (!queryList.length) return { jobs: jobs, ledger: [] };

  for (const q of queryList) {
    let outcomes;
    try {
      outcomes = await Promise.all(GENERAL_BOARD_FNS.map(function (fn) { return fn(q, location); }));
    } catch (e) {
      for (const name of GENERAL_BOARD_NAMES) attempts[name].push({ fetched: false, structure: false, count: 0, status: 0 });
      continue;
    }
    GENERAL_BOARD_NAMES.forEach(function (name, i) {
      const o = outcomes[i] || { jobs: [], fetched: false, structure: false, status: 0 };
      attempts[name].push({ fetched: !!o.fetched, structure: !!o.structure, count: (o.jobs || []).length, status: o.status });
      for (const j of o.jobs || []) jobs.push(j);
    });
  }

  const ledger = GENERAL_BOARD_NAMES.map(function (name) {
    const summary = summarizeBoard(attempts[name] || [], name);
    return { board: 'general-board:' + name, status: summary.status, count: summary.count, note: 'Scraped from ' + name + ' public search: ' + summary.reason };
  });
  return { jobs: jobs, ledger: ledger };
}

// Sums the per-query attempts of one board into a single honest status.
//   ok       - at least one listing was actually extracted
//   no-match - every reachable page looked structurally normal (a listing
//              signal was present) but nothing matched. A real answer.
//   error    - the request failed, or the page was fetched but no listing
//              signal was recognised at all. The source was not read.
export function summarizeBoard(attempts: any, boardName: any) {
  const total = attempts.reduce(function (n: any, a: any) { return n + (a.count || 0); }, 0);
  if (total > 0) return { status: 'ok', count: total, reason: 'extracted ' + total + ' listing' + (total === 1 ? '' : 's') + ' from the fetched pages' };
  const reachable = attempts.filter(function (a: any) { return a.fetched; });
  if (!attempts.length || reachable.length === 0) {
    const statuses = attempts.map(function (a: any) { return a.status; }).filter(function (s: any) { return s != null; });
    // A 4xx is a bot wall only when the board actually answered and refused us.
    // 404 is different: the URL does not exist at that shape, so the board
    // never received a question. Both are retrieval failures, but calling a
    // 404 "blocked" is a false and permanent diagnosis.
    const wallCodes = [...new Set(statuses.filter(function (s: any) { return s >= 400 && s < 500 && s !== 404; }))];
    const serverCodes = [...new Set(statuses.filter(function (s: any) { return s >= 500; }))];
    const goneCodes = [...new Set(statuses.filter(function (s: any) { return s === 404; }))];
    const hasNetwork = statuses.some(function (s: any) { return s === 0; });
    let reason;
    if (wallCodes.length) {
      reason = boardName + ' blocked us (HTTP ' + wallCodes.join(', ') + '). This board refuses automated requests from this network and no amount of parsing will change that.';
    } else if (serverCodes.length) {
      reason = boardName + ' server error (HTTP ' + serverCodes.join(', ') + ')';
    } else if (goneCodes.length) {
      reason = boardName + ' search endpoint returned HTTP ' + goneCodes.join(', ') + ' \u2014 that board URL no longer exists, so no question was ever asked of it';
    } else if (hasNetwork) {
      reason = boardName + ' network failure';
    } else {
      reason = 'request failed for all ' + attempts.length + ' quer' + (attempts.length === 1 ? 'y' : 'ies');
    }
    return { status: 'error', count: 0, reason: reason };
  }
  const shaped = reachable.filter(function (a: any) { return a.structure; });
  if (shaped.length === 0) {
    return { status: 'error', count: 0, reason: 'fetched ' + reachable.length + ' of ' + attempts.length + ' page(s) but recognised no job-card markup at all \u2014 the layout has probably changed, so this source could not be read' };
  }
  return { status: 'no-match', count: 0, reason: 'fetched ' + reachable.length + ' of ' + attempts.length + ' page(s), job-card markup present, but nothing matched the query filters' };
}

// --- individual board scrapers ---------------------------------------------
//
// Only the two that have ever returned real listings from a server-side fetch
// are kept. Indeed, Glassdoor and Monster are dropped from the default set:
// they are permanently blocked at the network layer from a datacenter IP, and
// the honest report of a permanent block on every run is noise, not signal.
// They remain available through the ATS/public-feed tiers.

// LinkedIn serves a fully server-rendered results list; this is the one general
// board that reliably works without a browser.
export async function searchLinkedIn(query: any, location: any) {
  const q = encodeURIComponent(query);
  const loc = location ? encodeURIComponent(location) : '';
  const url = 'https://www.linkedin.com/jobs/search?keywords=' + q + (loc ? '&location=' + loc : '') + '&f_TPR=r604800';
  const res = await fetchHtml(url);
  if (!res.ok) return { jobs: [], fetched: false, structure: false, status: res.status };
  const html: any = res.data;
  const jobs: any[] = [];
  const cards = html.split('data-entity-urn="urn:li:jobPosting:');
  for (let i = 1; i < cards.length && jobs.length < 20; i++) {
    const card = cards[i];
    const idMatch = card.match(/^([0-9]+)"/);
    if (!idMatch) continue;
    const id = idMatch[1];
    const titleMatch = card.match(/base-search-card__title"[^>]*>([^<]+)</);
    const companyMatch = card.match(/base-search-card__subtitle"[^>]*>([\s\S]*?)<\/h4>/);
    const locationMatch = card.match(/job-search-card__location"[^>]*>([^<]+)</);
    const dateMatch = card.match(/job-search-card__listdate"[^>]*datetime="([^"]+)"/);
    const urlMatch = card.match(/base-card__full-link"[^>]*href="([^"]+)"/);
    const company = companyMatch ? stripHtml(companyMatch[1].replace(/<a[^>]*>/g, '').replace(/<\/a>/g, '')) : '';
    const job = makeJob({
      id: 'linkedin_' + id,
      title: titleMatch ? stripHtml(titleMatch[1]) : '',
      company: company,
      location: locationMatch ? stripHtml(locationMatch[1]) : '',
      applyUrl: urlMatch ? decodeEntities(urlMatch[1]) : 'https://www.linkedin.com/jobs/view/' + id,
      source: 'linkedin',
      sourceUrl: 'https://www.linkedin.com/jobs/search',
      postedAt: dateMatch ? dateMatch[1] : null,
    });
    if (isUsableJob(job)) jobs.push(job);
  }
  // The listing signal is the posting URN itself, which is specific to a
  // populated results page. No URNs means we are not looking at markup we
  // understand.
  const signal = /data-entity-urn="urn:li:jobPosting:[^"]*"|base-search-card__title|jobs-search__results-list/i;
  return { jobs: jobs, fetched: true, structure: signal.test(html), status: res.status };
}

// Wellfound renders its results client-side and ignores ?query=, so it is kept
// only as a best-effort pass and reports honestly when it cannot be read.
export async function searchWellfound(query: any, location: any) {
  const q = encodeURIComponent(query);
  const loc = location ? encodeURIComponent(location) : '';
  const url = 'https://wellfound.com/jobs?query=' + q + (loc ? '&location=' + loc : '') + '&sort_by=recent';
  const res = await fetchHtml(url);
  if (!res.ok) return { jobs: [], fetched: false, structure: false, status: res.status };
  const html: any = res.data;
  const jobs: any[] = [];
  // Anchor to the job detail path shape rather than to a class substring: a
  // class match on "job" also matches navigation links.
  const linkRe = /<a[^>]+href="([^"]*\/jobs\/[0-9a-f][^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(html)) && jobs.length < 20) {
    const href = decodeEntities(m[1]);
    const snippet = stripHtml(m[2] || '');
    if (!snippet) continue;
    // Wellfound's card is "Title \n Company \n Location", which arrives as
    // separate block elements; stripHtml collapses them, so take the first two
    // sentences instead.
    const parts = snippet.split(/(?<=[a-z0-9)])\.\s+|\s+\|\s+/).filter(Boolean);
    const title = parts[0] || '';
    const company = parts[1] || '';
    const loc2 = parts.slice(2).join(', ');
    const job = makeJob({
      id: 'wellfound_' + stableId('wf', [href, title, company]),
      title: title,
      company: company,
      location: loc2,
      applyUrl: href.startsWith('http') ? href : 'https://wellfound.com' + href,
      source: 'wellfound',
      sourceUrl: 'https://wellfound.com/jobs',
      postedAt: null,
    });
    if (isUsableJob(job)) jobs.push(job);
  }
  const signal = /styles__card|styles__job|jobPosting|StartupsList/i;
  return { jobs: jobs, fetched: true, structure: signal.test(html), status: res.status };
}
// The general-board scrapers, in the order they are attempted per query.
export const GENERAL_BOARD_FNS = [searchLinkedIn, searchWellfound];
export const GENERAL_BOARD_NAMES = ['LinkedIn', 'Wellfound'];
