import { SEARCH_TOOL, WEB_SOURCE } from '../constants';

async function runWebSearch(ctx: any, query: any, maxResults: any, searchType: any, freshness: any) {
  if (!ctx.delegate) {
    return {
      status: 'not-connected',
      results: [],
      providerCount: 0,
      error: null,
      notice: 'The web portion of this request is not connected: the general "' + SEARCH_TOOL + '" tool is not available to this skill, so nothing was searched and no external sources were fetched. Only the documents supplied with this request were searched. This is a missing capability, not an empty result set.'
    };
  }
  let response = null;
  try {
    response = await ctx.delegate(SEARCH_TOOL, { query: query, maxResults: maxResults, searchType: searchType, freshness: freshness });
  } catch (error) {
    const message = (error as any) && (error as any).message ? (error as any).message : String(error);
    return { status: 'error', results: [], providerCount: 0, error: message, notice: 'The web search was attempted and failed, so the web portion of this request is missing rather than empty: ' + message + '. Only the documents supplied with this request were searched.' };
  }
  if (!response || response.error || response.success === false) {
    const rawStatus = String((response && response.status) || '');
    const rawMessage = String((response && (response.error || response.message)) || 'The web search tool returned no usable response.');
    const lowerMessage = rawMessage.toLowerCase();
    if (rawStatus === 'not-connected' || rawStatus === 'unavailable' || lowerMessage.indexOf('not registered') !== -1 || lowerMessage.indexOf('not-connected') !== -1) {
      return { status: 'not-connected', results: [], providerCount: 0, error: null, notice: 'The web portion of this request is not connected: the general "' + SEARCH_TOOL + '" tool reported that it is not registered in this environment, so nothing was searched and no external sources were fetched. Only the documents supplied with this request were searched. This is a missing capability, not an empty result set.' };
    }
    return { status: 'error', results: [], providerCount: 0, error: rawMessage, notice: 'The web search was attempted and returned an error, so the web portion of this request is missing rather than empty: ' + rawMessage + '. Only the documents supplied with this request were searched.' };
  }
  const rawResults = Array.isArray(response.results) ? response.results : [];
  const results = rawResults
    .filter(function (item: any) { return item && typeof item === 'object' && item.url; })
    .slice(0, maxResults)
    .map(function (item: any, index: any) {
      return {
        id: 'web_' + (index + 1),
        title: String(item.title || ('Web result ' + (index + 1))),
        url: String(item.url),
        snippet: String(item.snippet || ''),
        provider: 'web search',
        type: 'web-source',
        source: WEB_SOURCE
      };
    });
  if (!results.length) {
    return { status: 'no-results', results: [], providerCount: Number(response.count) || 0, error: null, notice: 'The web search ran and the search providers returned no results for this query. That is a real answer from the providers, not a failure and not a suppressed error. Only the documents supplied with this request were searched.' };
  }
  return { status: 'ok', results: results, providerCount: Number(response.count) || results.length, error: null, notice: 'Returned ' + results.length + ' public web ' + (results.length === 1 ? 'result' : 'results') + ' for this query. These are pointers to published pages, not analyst research, filings, or recommendations.' };
}

export { runWebSearch };
