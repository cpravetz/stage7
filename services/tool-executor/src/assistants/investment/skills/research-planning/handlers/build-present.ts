import { NL, SUPPLIED_SOURCE, WEB_SOURCE } from '../constants';
import { fmtMoney, fmtPct, fmtNum } from './helpers';

function buildPresent(action: any, result: any, input: any) {
  const L = [];

  if (action === 'search') {
    L.push('Research Search Results');
    L.push('=======================');
    L.push('Supplied documents matched: ' + (result.total || 0) + ' (showing page ' + (input.pagination && input.pagination.page ? input.pagination.page : 1) + ', limit ' + (input.pagination && input.pagination.limit ? input.pagination.limit : 10) + ').');
    L.push('Web results returned: ' + (result.webTotal || 0) + ' (web search status: ' + (result.webStatus || 'unknown') + ').');
    const allResults = result.results || [];
    const suppliedDocs = allResults.filter(function (d: any) { return d.source === SUPPLIED_SOURCE; });
    const webDocs = allResults.filter(function (d: any) { return d.source === WEB_SOURCE; });
    L.push('');
    if (suppliedDocs.length) {
      L.push('Supplied documents (caller-owned, searched in the request input):');
      suppliedDocs.forEach(function (d: any) {
        L.push('  - ' + (d.title || d.id || '(untitled)') + ' [' + (d.provider || 'unknown provider') + '] (' + (d.date || 'no date') + ')');
        if (d.rating) L.push('      Rating: ' + d.rating);
        if (d.sector) L.push('      Sector: ' + d.sector);
        if (d.summary) L.push('      Summary: ' + d.summary.slice(0, 160) + (d.summary.length > 160 ? '...' : ''));
      });
    } else {
      L.push('No supplied documents matched the query or the filters.');
    }
    L.push('');
    L.push('Web results (public search-engine snippets, not the supplied documents):');
    if (webDocs.length) {
      webDocs.forEach(function (d: any, i: any) {
        L.push('  ' + (i + 1) + '. ' + (d.title || '(untitled)'));
        L.push('     ' + (d.url || '(no url)'));
        if (d.snippet) L.push('     ' + d.snippet.slice(0, 240) + (d.snippet.length > 240 ? '...' : ''));
      });
    } else {
      L.push('  None. ' + (result.webNotice || 'No web search outcome was reported.'));
    }
  } else if (action === 'get-document') {
    L.push('Research Document');
    L.push('=================');
    if (result.document) {
      L.push('  Title: ' + (result.document.title || '(untitled)'));
      L.push('  Provider: ' + (result.document.provider || 'unknown'));
      L.push('  Type: ' + (result.document.type || '(unspecified)'));
      L.push('  Date: ' + (result.document.date || '(unspecified)'));
      L.push('  Rating: ' + (result.document.rating || '(none)'));
      L.push('  Sector: ' + (result.document.sector || '(none)'));
      if (result.document.summary) {
        L.push('');
        L.push('  Summary:');
        L.push('  ' + result.document.summary);
      }
    } else {
      L.push('No document was found for the requested ID.');
    }
  } else if (action === 'get-analyst-estimates' || action === 'get-earnings-calendar' || action === 'get-esg-scores' || action === 'monitor-alerts') {
    const providerMap: Record<string, any> = {
      'get-analyst-estimates': 'analyst estimates',
      'get-earnings-calendar': 'earnings calendar',
      'get-esg-scores': 'ESG scores',
      'monitor-alerts': 'price alert monitoring'
    };
    L.push('Not connected: ' + providerMap[action]);
    L.push('=========================================');
    L.push('No external provider is configured for ' + providerMap[action] + '. ' + result.notice);
  } else if (action === 'create-plan') {
    L.push('Financial Plan');
    L.push('==============');
    L.push('  Plan ID: ' + result.planId);
    const proj = result.projections || {};
    L.push('  Years to retirement: ' + fmtNum(proj.yearsToRetirement));
    L.push('  Retirement age: ' + fmtNum(proj.retirementAge));
    L.push('  Projected portfolio value: ' + fmtMoney(proj.portfolioValue));
    L.push('  Annual income (4% rule): ' + fmtMoney(proj.annualIncome));
    L.push('  Withdrawal rate: ' + fmtPct(proj.withdrawalRate));
    const goals = (result.clientProfile && result.clientProfile.goals) || [];
    if (goals.length) {
      L.push('');
      L.push('  Goals:');
      goals.forEach(function (g: any) { L.push('    - ' + g.name + ': target ' + fmtMoney(g.target) + ', current ' + fmtMoney(g.current)); });
    }
  } else if (action === 'run-projection' || action === 'update-plan' || action === 'scenario-comparison') {
    L.push('Projection Results');
    L.push('==================');
    L.push('  Plan ID: ' + (result.planId || '(none)'));
    if (result.baseCase) L.push('  Base case: supplied');
    else L.push('  Base case: (none)');
    const sc = result.scenarios || [];
    if (sc.length) {
      L.push('');
      L.push('  Scenarios:');
      sc.forEach(function (s: any) {
        L.push('    - ' + s.name + ': value ' + fmtMoney(s.portfolioValue) + ', success ' + fmtPct(s.successProbability));
      });
    } else {
      L.push('  No scenarios were supplied.');
    }
  } else if (action === 'tax-optimization') {
    L.push('Tax Optimization');
    L.push('================');
    if (result.strategies && result.strategies.length) {
      L.push('  Strategies:');
      result.strategies.forEach(function (s: any) { L.push('    - ' + s); });
    } else {
      L.push('  No strategies were supplied.');
    }
    L.push('  Estimated savings: ' + fmtMoney(result.estimatedSavings));
  } else if (action === 'estate-analysis') {
    L.push('Estate Analysis');
    L.push('===============');
    L.push('  Estate tax exposure: ' + fmtMoney(result.estateTaxExposure));
    if (result.recommendedActions && result.recommendedActions.length) {
      L.push('  Recommended actions:');
      result.recommendedActions.forEach(function (a: any) { L.push('    - ' + a); });
    } else {
      L.push('  No recommended actions were supplied.');
    }
  } else if (action === 'retirement-readiness') {
    L.push('Retirement Readiness');
    L.push('====================');
    L.push('  Readiness score: ' + fmtNum(result.readinessScore, 1) + ' / 100');
    L.push('  Funding gap: ' + fmtMoney(result.gap));
    if (result.recommendations && result.recommendations.length) {
      L.push('  Recommendations:');
      result.recommendations.forEach(function (r: any) { L.push('    - ' + r); });
    } else {
      L.push('  No recommendations were supplied.');
    }
  } else if (action === 'goal-tracking') {
    L.push('Goal Tracking');
    L.push('=============');
    const goals = result.goals || [];
    if (goals.length) {
      goals.forEach(function (g: any) {
        const status = g.onTrack ? 'on track' : 'not on track';
        L.push('  - ' + g.name + ': ' + status + ' (target ' + fmtMoney(g.target) + ', current ' + fmtMoney(g.current) + ')');
      });
    } else {
      L.push('  No goals were supplied.');
    }
  }

  L.push('');
  if (result.notice) {
    L.push('Note: ' + result.notice);
  }
  L.push('Source: ' + result.source);

  return [{ id: 'report', title: 'Research & Planning Report', kind: 'text', body: L.join(NL) }];
}

export { buildPresent };
