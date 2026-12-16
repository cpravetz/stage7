import * as path from 'path';

export const INTERCEPT_PRELOAD = path.join(__dirname, '..', 'fixtures', 'job-board-fetch-intercept.cjs');

// Card-shaped markup. The layout must carry the exact attribute triple each
// scraper's regex needs, and every title must contain the query term so it
// survives the skill's post-fetch filter.
export const INDEED_MANAGER_CARDS = `
<div id="searchResultsPages">
  <article data-jk="MG101" data-company-name="Delta Logistics" data-location="Chicago, IL">
    <h2><a href="/viewjob?jk=MG101">Engineering Manager</a></h2>
  </article>
  <article data-jk="MG102" data-company-name="Epsilon Media" data-location="Remote">
    <h2><a href="/viewjob?jk=MG102">Product Manager</a></h2>
  </article>
</div>`;



export const LINKEDIN_MANAGER_CARDS = `
<ul class="jobs-search__results-list">
  <li><div data-entity-urn="urn:li:jobPosting:50000001" data-company-name="Iota Labs" data-location="Austin, TX">
    <h3><a href="https://www.linkedin.com/jobs/view/50000001">Engineering Manager, Infrastructure</a></h3>
  </div></li>
</ul>`;

export const WELLFOUND_MANAGER_CARDS =
  '<div class="styles__results"><a href="/jobs/88001" class="styles__card">Growth Manager at Kappa AI</a></div>';




export const LINKEDIN_ENGINEER_CARDS = `
<ul class="jobs-search__results-list">
  <li><div data-entity-urn="urn:li:jobPosting:40000001" data-company-name="Eta Bank" data-location="New York, NY">
    <h3><a href="https://www.linkedin.com/jobs/view/40000001">Senior Engineer, Payments</a></h3>
  </div></li>
</ul>`;

export const WELLFOUND_ENGINEER_CARDS =
  '<div class="styles__results"><a href="/jobs/99101" class="styles__card">Founding Engineer at Iota Labs</a></div>';

// Card-shaped markup is present but nothing carries the attribute triple the
// extractor needs: the board answered and the layout looks normal, so this is a
// real, complete "no match" rather than a retrieval failure. That distinction is
// what lets the "No company names were provided" guidance be reached at all.

export const GLASSDOOR_EMPTY_SHELL =
  '<div class="react-job-listing"><article data-job-id="GD-none">No results matched your search.</article></div>';

export const MONSTER_EMPTY_SHELL = '<ul class="job-listing"><li class="job-result empty">No matching jobs</li></ul>';

export const LINKEDIN_EMPTY_SHELL = '<div class="jobs-search"><ul class="jobs-search__results-list"></ul><p>0 results</p></div>';

export const WELLFOUND_EMPTY_SHELL = '<div class="styles__results"><section class="StartupsList"><p>No startups matched</p></section></div>';

// A real Greenhouse board payload. updated_at is a genuine ISO-8601 instant, so
// the skill has an actual timestamp to render: without a listing, its
// formatPostedAt formatting is never exercised by this file at all.
export const GREENHOUSE_ACME_JOBS = JSON.stringify({
  jobs: [
    {
      id: 7001,
      title: 'Senior Platform Engineer',
      company_name: 'Acme',
      location: { name: 'Austin, TX' },
      absolute_url: 'https://boards.greenhouse.io/acme/jobs/7001',
      updated_at: '2026-08-14T09:30:00.000Z',
      metadata: [{ name: 'Salary', value: '$150,000 - $190,000 USD' }],
    },
    {
      id: 7002,
      title: 'Site Reliability Engineer',
      company_name: 'Acme',
      location: { name: 'Remote' },
      absolute_url: 'https://boards.greenhouse.io/acme/jobs/7002',
      updated_at: '2026-08-02T17:05:00.000Z',
      metadata: [],
    },
  ],
});

export const GREENHOUSE_ACME_JOB_DETAIL = JSON.stringify({
  content: '<p>Own the services that power Acme.</p>',
});

// The ATS probe order is Greenhouse, then Ashby, then Lever, then the guessed
// company career pages, and it stops at the first hit. Greenhouse answers here,
// so Ashby, Lever and the acme.com scraper are never reached; they are still
// routed so that no route this file owns can escape to the real network.
export const ASHBY_ACME_JOBS = JSON.stringify({ jobs: [] });
export const LEVER_ACME_POSTINGS = JSON.stringify([]);

export interface Route {
  urlPrefix: string;
  status?: number;
  body?: string;
}

/** The five general boards, one route each, in the order the skill probes them. */
// General boards are opt-in (useGeneralBoards) because the two that survive
// here both block or client-render for this host. Keyed by name, not position:
// a positional list silently shifted once a board was removed from the middle.
export const GENERAL_BOARD_URLS: Record<string, string> = {
  linkedin: 'https://www.linkedin.com/jobs/search?keywords=',
  wellfound: 'https://wellfound.com/jobs?query=',
};

export function generalBoardRoutes(bodies: Record<string, string | undefined>): Route[] {
  const routes: Route[] = [];
  for (const [board, body] of Object.entries(bodies)) {
    if (body) routes.push({ urlPrefix: GENERAL_BOARD_URLS[board], body });
  }
  return routes;
}

// A well-formed feed with no matching roles: the documented container is
// present and empty, which is a real answer, not a failure.
export const FEED_ROUTES_EMPTY: Route[] = [
  { urlPrefix: 'https://remoteok.com/api', body: '[{"legal":"notice"}]' },
  { urlPrefix: 'https://remotive.com/api/remote-jobs', body: '{"jobs":[]}' },
  { urlPrefix: 'https://www.arbeitnow.com/api/job-board-api', body: '{"data":[]}' },
  { urlPrefix: 'https://jobicy.com/api/v2/remote-jobs', body: '{"jobs":[]}' },
  { urlPrefix: 'https://weworkremotely.com/remote-jobs.rss', body: '<?xml version="1.0"?><rss version="2.0"><channel><title>WWR</title></channel></rss>' },
  { urlPrefix: 'https://himalayas.app/jobs/rss', body: '<?xml version="1.0"?><rss version="2.0"><channel><title>Himalayas</title></channel></rss>' },
];

export const MANAGER_ROUTES: Route[] = generalBoardRoutes({
  linkedin: LINKEDIN_MANAGER_CARDS,
  wellfound: WELLFOUND_MANAGER_CARDS,
});

export const EMPTY_ROUTES: Route[] = generalBoardRoutes({
  linkedin: LINKEDIN_EMPTY_SHELL,
  wellfound: WELLFOUND_EMPTY_SHELL,
});

// Job detail URLs are a longer prefix than the list URL, so the detail route is
// declared first: the interceptor takes the first matching prefix.
export const ENGINEER_ROUTES: Route[] = [
  { urlPrefix: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/', body: GREENHOUSE_ACME_JOB_DETAIL },
  { urlPrefix: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs', body: GREENHOUSE_ACME_JOBS },
  { urlPrefix: 'https://api.ashbyhq.com/posting-api/job-board/acme?', body: ASHBY_ACME_JOBS },
  { urlPrefix: 'https://api.lever.co/v0/postings/acme?', body: LEVER_ACME_POSTINGS },
  { urlPrefix: 'https://www.acme.com/', status: 404, body: 'gone' },
  { urlPrefix: 'https://acme.com/', status: 404, body: 'gone' },
  ...generalBoardRoutes({
    linkedin: LINKEDIN_ENGINEER_CARDS,
    wellfound: WELLFOUND_ENGINEER_CARDS,
  }),
];
