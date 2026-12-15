
import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import { SchemaRecord } from '../../../types';
import { investmentResultSchema } from '../investment-contract';
import { PORTFOLIO_RISK_PREAMBLE } from './portfolio-risk/preamble';

// Preamble-injected helpers (sandbox IIFE scope).
declare function resolvePortfolioOperation(input: Record<string, unknown>): string;
declare function analyzePortfolio(holdings: any, riskTolerance: any): any;
declare function optimizePortfolio(params: any): any;
declare function assessRisk(params: any): any;
declare function evaluateInvestment(params: any): any;
declare function buildPortfolioPresent(action: any, result: any): any[];

const portfolioAdvisoryInputSchema: SchemaRecord = createSchemaRecord({
  holdings: SchemaProps.objectArray(SchemaProps.object({ symbol: SchemaProps.text({ description: 'Asset symbol' }), quantity: SchemaProps.number({ description: 'Holding quantity', minimum: 0 }), value: SchemaProps.number({ description: 'Current holding value', minimum: 0 }), amount: SchemaProps.number({ description: 'Current holding value alias', minimum: 0 }), assetClass: SchemaProps.text({ description: 'Asset class' }), expectedReturn: SchemaProps.number({ description: 'Expected return as a decimal' }) }, { description: 'Portfolio holding' }), { description: 'Portfolio holdings used for analysis' }),
  portfolio: SchemaProps.object({ holdings: SchemaProps.objectArray(SchemaProps.object({ symbol: SchemaProps.text({ description: 'Asset symbol' }), value: SchemaProps.number({ description: 'Current value', minimum: 0 }) }, { description: 'Portfolio holding' }), { description: 'Portfolio holdings' }) }, { description: 'Portfolio object used for risk assessment' }),
  riskTolerance: SchemaProps.select(['Conservative', 'Moderate', 'Aggressive', 'Very Aggressive'], { description: 'Risk tolerance level' }),
  expectedReturns: SchemaProps.object({}, { description: 'Expected returns for assets, keyed by symbol' }),
  covarianceMatrix: SchemaProps.object({}, { description: 'Covariance matrix for assets' }),
  objective: SchemaProps.select(['max-sharpe', 'min-variance', 'max-return', 'risk-budget', 'custom'], { description: 'Optimization objective' }),
  constraints: SchemaProps.object({}, { description: 'Portfolio constraints such as longOnly, maxWeight, and sectorCaps' }),
  views: SchemaProps.object({}, { description: 'Market views for Black-Litterman' }),
  confidence: SchemaProps.object({}, { description: 'Confidence in views' }),
  benchmark: SchemaProps.text({ description: 'Benchmark symbol' }),
  scenarios: SchemaProps.objectArray(SchemaProps.object({ name: SchemaProps.text({ description: 'Scenario name' }), impact: SchemaProps.number({ description: 'Scenario impact as a decimal' }) }, { description: 'Stress-test scenario' }), { description: 'Scenarios for stress testing' }),
  confidenceLevel: SchemaProps.number({ description: 'Confidence level for VaR (for example, 0.95)', minimum: 0, maximum: 1 }),
  holdingPeriod: SchemaProps.number({ description: 'Holding period in days', minimum: 0 }),
  volatility: SchemaProps.number({ description: 'Portfolio volatility as a decimal', minimum: 0 }),
  riskFreeRate: SchemaProps.number({ description: 'Risk-free rate as a decimal' }),
  currency: SchemaProps.text({ description: 'Base currency' }),
  methods: SchemaProps.stringArray({ description: 'Risk methods to apply' }),
  symbols: SchemaProps.stringArray({ description: 'Symbols to evaluate' }),
  criteria: SchemaProps.object({}, { description: 'Evaluation criteria keyed by symbol' }),
  weights: SchemaProps.object({}, { description: 'Criteria weights keyed by criterion name' }),
  peerGroup: SchemaProps.text({ description: 'Peer group for comparison' })
}, {});

const PORTFOLIO_RISK_ADVISORY = createDeclarativeCodeSkill({
  id: 'portfolio-risk-advisory',
  name: 'Portfolio & Risk Advisory',
  description: 'Comprehensive portfolio analysis, optimization, risk assessment (VaR, stress testing), and investment evaluation using quantitative models and factor analysis.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  domainKnowledge: 'Portfolio construction, value-at-risk and stress testing, factor analysis, and quantitative allocation methods',
  inputSchema: portfolioAdvisoryInputSchema,
  outputSchema: investmentResultSchema('Portfolio analysis results including allocation, returns, VaR, and evaluation scores'),
  triggers: [
    { kind: 'event', on: 'market data update', eventId: 'investment.market_data.refreshed' },
    { kind: 'user', phrase_examples: ["Analyze my portfolio", "Optimize allocation", "Assess portfolio risk", "Run stress test", "Evaluate securities", "Check efficient frontier"] }
  ],
  isSkill: true,
  manifest: {
  },
  preamble: PORTFOLIO_RISK_PREAMBLE,
  handler: async function handler(input, ctx) {
      const NL = '\n';

      const store = ctx.store.load('portfolio-advisory', []);

      let action = 'unspecified';
      try {
        const OPERATIONS = ['analyze-portfolio', 'optimize', 'rebalance', 'efficient-frontier',
      'risk-budgeting', 'risk-assessment', 'stress-test', 'evaluate', 'factor-exposure', 'scenario-analysis'];
        action = resolvePortfolioOperation(input as Record<string, unknown>);
        let result: any;
        switch (action) {
          case 'analyze-portfolio':
            result = analyzePortfolio(input.holdings || [], input.riskTolerance);
            break;
          case 'optimize':
          case 'rebalance':
          case 'efficient-frontier':
          case 'risk-budgeting':
            result = optimizePortfolio(input);
            break;
          case 'risk-assessment':
          case 'stress-test':
            result = assessRisk(input);
            break;
          case 'evaluate':
          case 'factor-exposure':
          case 'scenario-analysis':
            result = evaluateInvestment(input);
            break;
          default:
            throw new Error('Unknown action: ' + action);
        }
        const record = { id: 'adv_' + Date.now(), action, input, result, createdAt: new Date().toISOString() };
        store.push(record);
        ctx.store.save('portfolio-advisory', store);
        result.storePath = ctx.store.getFilePath('portfolio-advisory');
        const present = buildPortfolioPresent(action, result);
        return { success: true, status: 'ok', data: result, error: null, present: present };
      } catch (error) {
        const msg = ((error as any) && (error as any).message) ? (error as any).message : String(error);
        return { success: false, status: 'error', data: null, error: msg, present: [{
          id: 'error',
          title: 'Error',
          kind: 'text',
          body: 'Portfolio advisory action "' + (action || '(unspecified)') + '" failed: ' + msg
        }] };
      }
    }
  });

export { PORTFOLIO_RISK_ADVISORY };
