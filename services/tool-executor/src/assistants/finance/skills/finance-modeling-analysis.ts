// @ts-nocheck

import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import { financeResultSchema } from '../finance-contract';

// Every figure below describes the same entity and the same model setup on every
// run, so none of it is per-run user input. Asking the user to retype a discount
// rate each time the model refreshes is the onus the operator config removes.
const financeModelingAnalysisConfigSchema = createSchemaRecord({
  dataSource: SchemaProps.text({
    description: 'System or file the model figures are read from, such as ledger, erp, or a stored financial snapshot',
    required: true,
  }),
  entity: SchemaProps.text({ description: 'Entity the model describes, such as a business unit or legal entity' }),
  revenue: SchemaProps.number({ description: 'Starting annual revenue', minimum: 0, default: 0 }),
  costs: SchemaProps.number({ description: 'Starting annual costs', minimum: 0, default: 0 }),
  periods: SchemaProps.integer({ description: 'Number of projection periods (years)', minimum: 1, maximum: 20, default: 5 }),
  growthRate: SchemaProps.number({ description: 'Annual revenue growth rate (%)', default: 5 }),
  costGrowthRate: SchemaProps.number({ description: 'Annual cost growth rate (%)', default: 3 }),
  taxRate: SchemaProps.number({ description: 'Corporate tax rate (%)', minimum: 0, maximum: 100, default: 21 }),
  discountRate: SchemaProps.number({ description: 'Discount rate for NPV (%)', minimum: 0, maximum: 50, default: 10 }),
  capexSchedule: SchemaProps.objectArray(SchemaProps.number({ description: 'Capital expenditure per period' }), { description: 'Array of capex per period', default: [] }),
  workingCapitalPct: SchemaProps.number({ description: 'Working capital as % of revenue change', minimum: 0, maximum: 50, default: 10 }),
  cadence: SchemaProps.text({ description: 'How often the model refreshes', default: 'monthly' }),
}, { required: ['dataSource'] });

const financeModelingAnalysisOutputSchema = financeResultSchema(
  'Model refresh: per-period projections (revenue, costs, margins, EBIT, NOPAT, capex, working capital, free cash flow), '
  + 'a summary block (NPV, IRR, payback period, total revenue, total costs, total FCF, average margins, ROIC), '
  + 'and base/bull/bear sensitivity results',
);

const financeModelingAnalysisSkill = createDeclarativeCodeSkill({
  id: 'finance-modeling-analysis',
  name: 'Finance Modeling & Analysis',
  description: 'Produce financial models with revenue projections, FCFF, NPV, IRR, and sensitivity analysis, refreshed on a schedule.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  domainKnowledge: 'Corporate finance principles, US GAAP/IFRS standards, financial modeling, and capital allocation strategies',
  configSchema: financeModelingAnalysisConfigSchema,
  // Present but empty: every figure is operator config, so there is nothing for
  // the user to fill in per run. The schema object stays so the registry has a
  // uniform shape for every skill.
  inputSchema: createSchemaRecord({}),
  outputSchema: financeModelingAnalysisOutputSchema,
  isSkill: true,
  manifest: {},
  handler: async function handler(input, ctx) {
      function round2(n) { return Math.round(n * 100) / 100; }
      function round4(n) { return Math.round(n * 10000) / 10000; }

      const cfg = ctx.config || {};
      const dataSource = String(cfg.dataSource || '');
      const entity = String(cfg.entity || '');
      const revenue = cfg.revenue || 0;
      const costs = cfg.costs || 0;
      const periods = Math.max(1, Math.min(20, Math.floor(cfg.periods || 5)));
      const growthRate = (cfg.growthRate || 5) / 100;
      const costGrowthRate = (cfg.costGrowthRate || 3) / 100;
      const taxRate = (cfg.taxRate || 21) / 100;
      const discountRate = (cfg.discountRate || 10) / 100;
      const capexSchedule = Array.isArray(cfg.capexSchedule) ? cfg.capexSchedule : [];
      const workingCapitalPct = (cfg.workingCapitalPct || 10) / 100;

      // Without a configured data source, or with a source but no figures behind
      // it, there is nothing to model. Say so plainly: a model built from
      // defaulted zeroes is arithmetically valid and completely meaningless, and
      // it reads as a real result.
      if (!dataSource) {
        return ctx.emit.notConnected(
          'No financial data source is configured',
          'Set dataSource in this Skill\u2019s settings to the ledger, ERP, or snapshot the figures come from.',
        );
      }
      if (!revenue && !costs) {
        return ctx.emit.notConnected(
          'The configured data source has no figures to model',
          'Set revenue or costs in this Skill\u2019s settings, or point dataSource at a source that supplies them.',
        );
      }

      const projections = [];
      let cumulativeFCF = 0;
      let prevRevenue = revenue;

      for (let i = 1; i <= periods; i++) {
        const rev = revenue * Math.pow(1 + growthRate, i);
        const cst = costs * Math.pow(1 + costGrowthRate, i);
        const grossProfit = rev - cst;
        const grossMargin = rev > 0 ? grossProfit / rev : 0;
        const ebitda = grossProfit;
        const ebitdaMargin = rev > 0 ? ebitda / rev : 0;
        const depreciation = capexSchedule[i - 1] || (rev * 0.05);
        const ebit = ebitda - depreciation;
        const nopat = ebit * (1 - taxRate);
        const capex = capexSchedule[i - 1] || 0;
        const workingCapitalChange = (rev - prevRevenue) * workingCapitalPct;
        const freeCashFlow = nopat + depreciation - capex - workingCapitalChange;
        cumulativeFCF += freeCashFlow;
        projections.push({
          period: i, revenue: round2(rev), costs: round2(cst), grossProfit: round2(grossProfit),
          grossMargin: round4(grossMargin), ebitda: round2(ebitda), ebitdaMargin: round4(ebitdaMargin),
          depreciation: round2(depreciation), ebit: round2(ebit), nopat: round2(nopat),
          capex: round2(capex), workingCapitalChange: round2(workingCapitalChange),
          freeCashFlow: round2(freeCashFlow), cumulativeFCF: round2(cumulativeFCF),
        });
        prevRevenue = rev;
      }

      function npv(cashFlows, rate) {
        return cashFlows.reduce((sum, cf, i) => sum + cf / Math.pow(1 + rate, i + 1), 0);
      }
      function irr(cashFlows, guess = 0.1) {
        let rate = guess;
        for (let iter = 0; iter < 100; iter++) {
          let npvVal = 0; let dnpv = 0;
          for (let i = 0; i < cashFlows.length; i++) {
            const denom = Math.pow(1 + rate, i + 1);
            npvVal += cashFlows[i] / denom;
            dnpv -= (i + 1) * cashFlows[i] / (denom * (1 + rate));
          }
          if (Math.abs(dnpv) < 1e-10) break;
          const newRate = rate - npvVal / dnpv;
          if (Math.abs(newRate - rate) < 1e-6) { rate = newRate; break; }
          rate = newRate;
          if (rate < -0.99) { rate = -0.99; break; }
          if (rate > 10) { rate = 10; break; }
        }
        return rate;
      }

      const fcfSeries = projections.map(p => p.freeCashFlow);
      const npvVal = npv(fcfSeries, discountRate);
      const irrVal = irr(fcfSeries);
      let paybackPeriod = null; let cum = 0;
      for (let i = 0; i < fcfSeries.length; i++) {
        cum += fcfSeries[i];
        if (cum >= 0) { paybackPeriod = i + 1; break; }
      }
      const totalRevenue = projections.reduce((s, p) => s + p.revenue, 0);
      const totalCosts = projections.reduce((s, p) => s + p.costs, 0);
      const totalFCF = projections.reduce((s, p) => s + p.freeCashFlow, 0);
      const avgGrossMargin = projections.reduce((s, p) => s + p.grossMargin, 0) / periods;
      const avgEbitdaMargin = projections.reduce((s, p) => s + p.ebitdaMargin, 0) / periods;
      const avgFcfMargin = totalRevenue > 0 ? totalFCF / totalRevenue : 0;
      const investedCapital = projections.reduce((s, p) => s + p.capex, 0) + projections[0].revenue * workingCapitalPct;
      const roic = investedCapital > 0 ? projections[projections.length - 1].nopat / investedCapital : 0;

      // Returns the NPV and IRR of the scenario's own cash flow series. Returning the base series here
      // would make bull, base and bear report identical numbers, which reads as a sensitivity analysis
      // while carrying no sensitivity at all.
      function runScenario(growthAdj, costAdj) {
        const series = []; let prevRev = revenue;
        for (let i = 1; i <= periods; i++) {
          const rev = revenue * Math.pow(1 + growthRate + growthAdj, i);
          const cst = costs * Math.pow(1 + costGrowthRate + costAdj, i);
          const ebitda = rev - cst; const dep = capexSchedule[i - 1] || (rev * 0.05);
          const ebit = ebitda - dep; const nopat = ebit * (1 - taxRate);
          const capex = capexSchedule[i - 1] || 0;
          const wcChange = (rev - prevRev) * workingCapitalPct;
          series.push(nopat + dep - capex - wcChange); prevRev = rev;
        }
        return { npv: npv(series, discountRate), irr: irr(series) };
      }

      const sensitivity = { base: runScenario(0, 0), bull: runScenario(0.02, -0.01), bear: runScenario(-0.02, 0.01) };
      const model = {
        projections,
        summary: { npv: round2(npvVal), irr: round4(irrVal), paybackPeriod: paybackPeriod ? round2(paybackPeriod) : null,
          totalRevenue: round2(totalRevenue), totalCosts: round2(totalCosts), totalFCF: round2(totalFCF),
          avgGrossMargin: round4(avgGrossMargin), avgEbitdaMargin: round4(avgEbitdaMargin), avgFcfMargin: round4(avgFcfMargin), roic: round4(roic) },
        sensitivity: { base: { npv: round2(sensitivity.base.npv), irr: round4(sensitivity.base.irr) },
          bull: { npv: round2(sensitivity.bull.npv), irr: round4(sensitivity.bull.irr) },
          bear: { npv: round2(sensitivity.bear.npv), irr: round4(sensitivity.bear.irr) } },
      };

      // Persist the model to the shared store so UX and follow-up skills can
      // retrieve it. The store is a reconciled ARRAY of model records (audit 2
      // F6): it used to be an object envelope saved verbatim inside two empty
      // try/catch blocks, so a concurrent run's models were silently dropped,
      // and a failed write — including the StoreConflictError the reconcile
      // deliberately raises — was swallowed while the run still reported
      // success. Read through the old envelope shape, and let errors
      // propagate: a conflict surfaces honestly per §4.3 instead of an
      // "analysis saved" result whose write never landed anywhere.
      const parsedModels = ctx.store.load('models', []);
      const priorModels = Array.isArray(parsedModels)
        ? parsedModels
        : (parsedModels && Array.isArray(parsedModels.models) ? parsedModels.models : []);
      const entry = {
        // Time alone is not an identity: two models persisted in the same
        // millisecond would reconcile into one record. Add a random segment.
        id: 'fm_' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        createdAt: new Date().toISOString(), dataSource, entity, config: cfg, model,
      };
      ctx.store.save('models', priorModels.concat([entry]));

      // Build a human-readable summary derived from the computed model (honest, deterministic)
      const lines = [];
      lines.push('Financial Model for ' + (entity || 'configured entity'));
      lines.push('Data source: ' + dataSource);
      lines.push('NPV: ' + model.summary.npv + ' | IRR: ' + model.summary.irr + ' | Payback (yrs): ' + (model.summary.paybackPeriod || 'N/A'));
      lines.push('Total Revenue (proj): ' + model.summary.totalRevenue + ' | Total FCF (proj): ' + model.summary.totalFCF);
      lines.push('Average gross margin: ' + model.summary.avgGrossMargin + ' | Average EBITDA margin: ' + model.summary.avgEbitdaMargin);
      lines.push('Sensitivity (NPV): base=' + model.sensitivity.base.npv + ', bull=' + model.sensitivity.bull.npv + ', bear=' + model.sensitivity.bear.npv);
      lines.push('\nNote: Projections are computed locally from the configured figures; this is not third-party market data.');

            const present = [{ id: 'finance-modeling-analysis', title: 'Financial Model Summary', kind: 'text', body: lines.join('\n') }];

      // Without this the handler computes a model and returns undefined, so the
      // run reports "no output" and the persisted model is never surfaced.
      return ctx.emit.success({ present, data: { dataSource, entity, model } });
    }
  });

// Refreshes on a cadence from operator config. There is no per-run decision for
// the user to make, so a user trigger would only offer them a form to retype the
// same numbers.
financeModelingAnalysisSkill.triggers = [
  { kind: 'schedule', cron: '0 */4 * * *' }, // OD-24 D3: was 'periodic model refresh from the configured data source' — refreshed every 4 hours.
];

export { financeModelingAnalysisSkill };
