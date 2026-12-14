// @ts-nocheck

import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import { investmentResultSchema } from '../investment-contract';
import { RESEARCH_PLANNING_PREAMBLE } from './research-planning/preamble';

const researchPlanningInputSchema = createSchemaRecord({
  query: SchemaProps.text({ description: 'Search query' }),
  symbol: SchemaProps.text({ description: 'Stock symbol' }),
  documentId: SchemaProps.text({ description: 'Document ID to retrieve' }),
  documents: SchemaProps.objectArray(SchemaProps.object({ id: SchemaProps.text({ description: 'Document identifier' }), title: SchemaProps.text({ description: 'Document title' }), type: SchemaProps.text({ description: 'Document type' }), provider: SchemaProps.text({ description: 'Document provider' }), date: SchemaProps.text({ description: 'Document date' }), rating: SchemaProps.text({ description: 'Document rating' }), summary: SchemaProps.text({ description: 'Document summary' }), sector: SchemaProps.text({ description: 'Document sector' }) }, { description: 'Research document supplied by the caller' }), { description: 'Research documents supplied by the caller' }),
  filters: SchemaProps.object({
    dateRange: SchemaProps.object({ start: SchemaProps.text({ description: 'Start date (ISO 8601)' }), end: SchemaProps.text({ description: 'End date (ISO 8601)' }) }, { description: 'Date range for research filters' }),
    provider: SchemaProps.text({ description: 'Provider filter' }),
    documentType: SchemaProps.text({ description: 'Document type filter' }),
    sector: SchemaProps.text({ description: 'Sector filter' }),
    rating: SchemaProps.text({ description: 'Rating filter' })
  }, { description: 'Filters for research queries' }),
  pagination: SchemaProps.object({ page: SchemaProps.number({ description: 'One-based page number', minimum: 1 }), limit: SchemaProps.number({ description: 'Maximum results per page', minimum: 1 }) }, { description: 'Pagination parameters. Applies to supplied documents; web results are bounded by maxResults.' }),
  maxResults: SchemaProps.number({ description: 'Maximum number of web results to request from the general web search tool (1-50)', minimum: 1, maximum: 50 }),
  searchType: SchemaProps.select(['web', 'images', 'news'], { description: 'Type of web search to run for the web portion of a search' }),
  freshness: SchemaProps.select(['day', 'week', 'month', 'year'], { description: 'Recency filter for the web portion of a search, applied by the search providers that honor one' }),
  clientProfile: SchemaProps.object({
    age: SchemaProps.number({ description: 'Client age' }),
    income: SchemaProps.number({ description: 'Annual income' }),
    expenses: SchemaProps.number({ description: 'Annual expenses' }),
    assets: SchemaProps.object({ total: SchemaProps.number({ description: 'Total asset value' }) }, { description: 'Assets breakdown' }),
    liabilities: SchemaProps.object({}, { description: 'Liabilities breakdown' }),
    goals: SchemaProps.objectArray(SchemaProps.object({ name: SchemaProps.text({ description: 'Goal name' }), target: SchemaProps.number({ description: 'Goal target value' }), current: SchemaProps.number({ description: 'Current goal value' }), dueDate: SchemaProps.text({ description: 'Goal due date' }) }, { description: 'Financial goal' }), { description: 'Financial goals' }),
    riskTolerance: SchemaProps.text({ description: 'Risk tolerance' }),
    dependents: SchemaProps.number({ description: 'Number of dependents' })
  }, { description: 'Client profile for financial planning' }),
  planId: SchemaProps.text({ description: 'Existing plan ID to update' }),
  assumptions: SchemaProps.object({
    inflationRate: SchemaProps.number({ description: 'Annual inflation rate as a decimal' }),
    marketReturn: SchemaProps.number({ description: 'Annual market return as a decimal' }),
    retirementAge: SchemaProps.number({ description: 'Target retirement age' }),
    withdrawalRate: SchemaProps.number({ description: 'Withdrawal rate as a decimal' })
  }, { description: 'Planning assumptions supplied by the caller' }),
  scenarios: SchemaProps.objectArray(SchemaProps.object({ name: SchemaProps.text({ description: 'Scenario name' }), portfolioValue: SchemaProps.number({ description: 'Scenario portfolio value' }), successProbability: SchemaProps.number({ description: 'Scenario success probability', minimum: 0, maximum: 1 }) }, { description: 'Projection scenario supplied by the caller' }), { description: 'Scenarios for projection' }),
  baseCase: SchemaProps.object({}, { description: 'Base-case projection supplied by the caller' }),
  strategies: SchemaProps.stringArray({ description: 'Tax strategies supplied by the caller' }),
  estimatedSavings: SchemaProps.number({ description: 'Estimated tax savings supplied by the caller' }),
  estateTaxExposure: SchemaProps.number({ description: 'Estate tax exposure supplied by the caller' }),
  recommendedActions: SchemaProps.stringArray({ description: 'Recommended actions supplied by the caller' }),
  readinessScore: SchemaProps.number({ description: 'Retirement readiness score supplied by the caller', minimum: 0, maximum: 100 }),
  gap: SchemaProps.number({ description: 'Retirement funding gap supplied by the caller' }),
  recommendations: SchemaProps.stringArray({ description: 'Recommendations supplied by the caller' }),
  goals: SchemaProps.objectArray(SchemaProps.object({ name: SchemaProps.text({ description: 'Goal name' }), target: SchemaProps.number({ description: 'Goal target value' }), current: SchemaProps.number({ description: 'Current goal value' }), onTrack: SchemaProps.boolean({ description: 'Whether the goal is on track' }) }, { description: 'Goal record supplied by the caller' }), { description: 'Goal records supplied by the caller' }),
  startDate: SchemaProps.text({ description: 'Calendar start date (ISO 8601)' }),
  endDate: SchemaProps.text({ description: 'Calendar end date (ISO 8601)' })
}, {});

export const RESEARCH_PLANNING = createDeclarativeCodeSkill({
  id: 'research-planning',
  name: 'Research & Planning',
  description: 'Market and security research: filters the research documents supplied with the request, and supplements them with a real live web search for public source pointers via the general web search tool, labelling supplied material and web results apart and reporting whether the web portion returned results, returned none, errored, or was unavailable; a web portion that could not be retrieved is surfaced at the top level as a partial result with an error, or as a failure when nothing was returned at all, never as a clean pass. Financial planning actions compute projections from supplied profile values and assumptions. Analyst estimates, the earnings calendar, ESG scores, and price alerts are declared but not connected to any data provider and return no data.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  domainKnowledge: 'Equity research methods, earnings and filing analysis, ESG evaluation, and financial planning projections',
  inputSchema: researchPlanningInputSchema,
  outputSchema: investmentResultSchema('Research results, planning projections, and analysis records'),
  triggers: [
    { kind: 'user', phrase_examples: ['Research this stock', 'Get analyst reports', 'Check ESG scores', 'Create financial plan', 'Check retirement readiness', 'Run tax optimization'] }
  ],
  isSkill: true,
  manifest: {
    lowerOrderTools: ['search']
  },
  preamble: RESEARCH_PLANNING_PREAMBLE,
  handler: async function handler(input, ctx) {
    return mainHandler(input, ctx);
  },
});

export { RESEARCH_PLANNING };
