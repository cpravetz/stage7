import { SEARCH_TOOL, SUPPLIED_SOURCE, WEB_SOURCE } from '../constants';
import { runWebSearch } from './web-search';

function filterSuppliedDocuments(filters: any, normalizedQuery: any, suppliedDocuments: any[]) {
  return suppliedDocuments.filter(function (d: any) {
    const matchesQuery = !normalizedQuery || (d.title || '').toLowerCase().includes(normalizedQuery) || (d.summary || '').toLowerCase().includes(normalizedQuery);
    const matchesProvider = !filters.provider || d.provider === filters.provider;
    const matchesType = !filters.documentType || d.type === filters.documentType;
    const matchesSector = !filters.sector || (d.sector || '').toLowerCase().includes(filters.sector.toLowerCase());
    const matchesRating = !filters.rating || d.rating === filters.rating;
    return matchesQuery && matchesProvider && matchesType && matchesSector && matchesRating;
  }).map(function (d: any) { return Object.assign({}, d, { source: SUPPLIED_SOURCE }); });
}

async function searchResearch(ctx: any, params: any, suppliedDocuments: any[]) {
  const { query, filters = {}, pagination = { page: 1, limit: 10 } } = params;
  const rawQuery = String(query || '').trim();
  const normalizedQuery = rawQuery.toLowerCase();
  const page = Math.max(1, Number(pagination.page) || 1);
  const limit = Math.max(1, Number(pagination.limit) || 10);

  const suppliedMatches = filterSuppliedDocuments(filters, normalizedQuery, suppliedDocuments);
  const suppliedPage = suppliedMatches.slice((page - 1) * limit, page * limit);

  const maxResults = Math.max(1, Math.min(50, Number(params.maxResults) || 10));
  const searchType = ['web', 'images', 'news'].indexOf(params.searchType) >= 0 ? String(params.searchType) : 'web';
  const freshness = ['day', 'week', 'month', 'year'].indexOf(params.freshness) >= 0 ? String(params.freshness) : null;

  const web = rawQuery
    ? await runWebSearch(ctx, rawQuery, maxResults, searchType, freshness)
    : { status: 'not-requested', results: [], providerCount: 0, error: null, notice: 'No query was supplied, so no web search was run: the web search tool requires a query. Only the documents supplied with this request were searched.' };

  const results = suppliedPage.concat(web.results);
  const source = suppliedPage.length && web.results.length
    ? 'supplied-input+web-search'
    : (web.results.length ? WEB_SOURCE : SUPPLIED_SOURCE);

  const notice = [
    suppliedMatches.length
      ? 'Supplied documents are the primary source: ' + suppliedMatches.length + ' of ' + suppliedDocuments.length + ' supplied document(s) matched, and page ' + page + ' (limit ' + limit + ') of those is shown. These are the caller-supplied documents.'
      : (suppliedDocuments.length ? 'No supplied documents matched this query or these filters.' : 'No research documents were supplied with this request, so there was no caller material to search.'),
    web.notice,
    'Freshness for the web portion: ' + (freshness || 'not set (no recency filter was requested)') + '. That recency bound is applied by the Google, LangSearch and SearxNG providers. It cannot be applied by DuckDuckGo, whose Instant Answer API has no recency parameter and which logs a warning naming the dropped value. The provider that actually served this query is not reported back to this skill, so treat the recency bound as applied per provider rather than assured, and check the search tool logs if the bound is material.',
    'The provider, documentType, rating, and sector filters and the pagination settings apply only to the supplied documents. Web results are public search-engine snippets and are not filtered, ranked, or verified against those fields, and they are not analyst estimates, filings, or investment advice.'
  ].join(' ');

  const webFailed = web.status === 'not-connected' || web.status === 'error';
  const returnedCount = results.length;
  const webFailureReason = web.status === 'not-connected'
    ? 'the web portion of this request could not be run at all: the general "' + SEARCH_TOOL + '" tool is not connected, so nothing was searched and no external sources were fetched'
    : 'the web portion of this request was attempted and failed, so it is missing rather than empty: ' + (web.error || 'the web search tool returned no usable response');
  const webFailureSentence = webFailureReason.charAt(0).toUpperCase() + webFailureReason.slice(1) + '. The web outcome is recorded as webStatus "' + web.status + '".';

  let runStatus = 'ok';
  let runError = null;
  if (webFailed && !returnedCount) {
    runStatus = web.status === 'not-connected' ? 'not-connected' : 'error';
    runError = 'RESEARCH SEARCH FAILED. ' + webFailureSentence + ' No supplied documents matched this query or these filters either, so this run produced no research material at all. It did not determine that no research on this query exists, and it is not an empty result set.';
  } else if (webFailed) {
    runStatus = 'partial';
    runError = 'RESEARCH SEARCH PARTIAL. ' + webFailureSentence + ' The ' + returnedCount + ' caller-supplied document(s) returned here are the only material this run produced, so this is a partial answer and not a complete one about this query.';
  } else if (web.status === 'no-results' && !returnedCount) {
    runStatus = 'no-results';
  }

  return {
    results: results,
    total: suppliedMatches.length,
    suppliedTotal: suppliedMatches.length,
    suppliedPage: suppliedPage.length,
    webTotal: web.results.length,
    counts: { supplied: suppliedMatches.length, web: web.results.length },
    webStatus: web.status,
    webNotice: web.notice,
    webError: web.error,
    webProviderCount: web.providerCount,
    webRequest: { tool: SEARCH_TOOL, query: rawQuery, maxResults: maxResults, searchType: searchType, freshness: freshness },
    source: source,
    status: runStatus,
    runError: runError,
    notice: notice
  };
}

export { filterSuppliedDocuments, searchResearch };
