import { careerResultSchema } from '../career-contract';

const NL = '\n';

export function buildFailureLines(list: any[]) {
  return list.map((f: any) => '  [FAILED] ' + ((f && f.board) || 'unknown source') + ' \u2014 ' + ((f && f.note) || 'this source could not be retrieved or read')).join('\n');
}

export function buildDiscoveryBlockedBody(error: string, discoveryFailures: any[]) {
  const body = [
    'JOB SEARCH HAD NOTHING TO SEARCH',
    '==========================',
    '',
    error,
  ];
  if (discoveryFailures.length) body.push('', 'Sources attempted:', buildFailureLines(discoveryFailures));
  return body.join(NL);
}

export function buildDiscoveryFailedBody(error: string, discoveryFailures: any[]) {
  const body = [
    'JOB SEARCH FAILED',
    '=============',
    '',
    error,
  ];
  if (discoveryFailures.length) body.push('', 'Sources attempted:', buildFailureLines(discoveryFailures));
  return body.join(NL);
}

export function buildRankedLink(job: any) {
  if (!job) return null;
  const url = String(job.applyUrl || job.sourceUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const title = String(job.title || '').trim();
  if (!title) return null;
  const company = String(job.company || '').trim();
  const detail = [];
  if (company) detail.push(company);
  if (typeof job.score === 'number') detail.push('fit ' + job.score);
  if (job.location) detail.push(job.location);
  return { label: title, url: url, detail: detail.join(' \u00b7 ') || undefined };
}

export function buildSummaryLines(ranked: any[], discoveryData: any, jobTitles: string[], companies: string[], droppedOffTarget: any[], roleQueries: string[]) {
  const lines = [];
  lines.push('Search & Fit Ranking');
  lines.push('====================');
  lines.push('');
  lines.push('Ranked roles: ' + ranked.length + ' (from ' + (discoveryData.total || 0) + ' discovered listing' + ((discoveryData.total || 0) === 1 ? '' : 's') + ')');
  if (jobTitles.length) lines.push('Titles searched: ' + jobTitles.join(', '));
  if (companies.length) lines.push('Companies: ' + companies.join(', '));
  if (droppedOffTarget.length) {
    lines.push('Not shown as matches: ' + droppedOffTarget.length + ' role' + (droppedOffTarget.length === 1 ? '' : 's') + ' whose title did not match' + (roleQueries.length ? ' "' + roleQueries.join('", "') + '"' : ' your target roles'));
  }
  return lines.join(NL);
}

export function buildPartialNote(ranked: any[], runError: string, discoveryFailures: any[]) {
  return 'PARTIAL RESULT. The ' + ranked.length + ' ranked role' + (ranked.length === 1 ? '' : 's') + ' below come only from the job sources that answered. ' + runError + ' Roles on the sources that could not be retrieved are missing from this ranking because they were never read, not because they do not exist.';
}

export function buildAllOffTargetNote(droppedOffTarget: any[], roleQueries: string[]) {
  return 'None of the ' + droppedOffTarget.length + ' discovered role' + (droppedOffTarget.length === 1 ? '' : 's') + ' matched ' +
    (roleQueries.length ? '"' + roleQueries.join('", "') + '"' : 'your target roles') +
    ' by title, so nothing is shown. The job boards answered, but every posting they returned was for a different role. Widen the role terms, or set minRoleScore to 0 to see everything that was discovered.';
}

export function buildDiscoveryNote(discoveryData: any, ranked: any[]) {
  return discoveryData.note || (ranked.length ? null : 'Discovery ran but returned no matching roles. Widen your filters or add more companies.');
}

export function buildRankedListingsBlock(ranked: any[], runStatus: string) {
  const RANKED_LINK_CAP = 200;
  const links = ranked.map(buildRankedLink).filter(Boolean);
  if (!links.length) return null;
  const shown = links.slice(0, RANKED_LINK_CAP);
  return {
    id: 'ranked-listings',
    title: 'Ranked roles (' + links.length + ')',
    kind: 'text',
    body: shown.length < links.length
      ? 'Showing the top ' + shown.length + ' of ' + links.length + ' ranked roles. The full set is in data.ranked.'
      : 'Every ranked role, linked to the posting. Each opens in a new tab.',
    links: shown,
  };
}

export function buildPartialBlock(runError: string, discoveryFailures: any[]) {
  return {
    id: 'partial',
    title: 'PARTIAL RESULT \u2014 ' + discoveryFailures.length + ' source' + (discoveryFailures.length === 1 ? '' : 's') + ' were never read',
    kind: 'text',
    body: [
      'PARTIAL RESULT. This ranking is not a complete answer about the job market.',
      '',
      runError,
      '',
      'Sources that could not be retrieved or read:',
      buildFailureLines(discoveryFailures),
    ].join('\n'),
  };
}