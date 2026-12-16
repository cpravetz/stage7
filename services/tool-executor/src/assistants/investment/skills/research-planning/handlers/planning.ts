import { finiteNumber } from './helpers';

export async function createFinancialPlan(params: any) {
  const profile = params.clientProfile || {};
  const assumptions = params.assumptions || {};
  const age = finiteNumber(profile.age);
  const retirementAge = finiteNumber(assumptions.retirementAge);
  const yearsToRetirement = age !== null && retirementAge !== null ? Math.max(0, retirementAge - age) : null;
  const assetsTotal = finiteNumber(profile.assets?.total);
  const marketReturn = finiteNumber(assumptions.marketReturn);
  const inflationRate = finiteNumber(assumptions.inflationRate);
  const withdrawalRate = finiteNumber(assumptions.withdrawalRate);
  const futureValue = assetsTotal !== null && marketReturn !== null && inflationRate !== null && yearsToRetirement !== null ? assetsTotal * Math.pow(1 + marketReturn - inflationRate, yearsToRetirement) : null;
  const annualIncome = futureValue !== null && withdrawalRate !== null ? futureValue * withdrawalRate : null;
  return {
    planId: 'plan_' + Date.now(),
    clientProfile: profile,
    assumptions,
    projections: { retirementAge, yearsToRetirement, portfolioValue: futureValue, annualIncome, withdrawalRate },
    recommendations: [],
    taxOptimization: null,
    estateAnalysis: null,
    source: 'supplied-input',
    notice: 'Planning calculations use only supplied profile values and assumptions; no external planning provider or generic recommendations were used.'
  };
}

export async function runProjection(params: any) {
  const scenarios = Array.isArray(params.scenarios) ? params.scenarios : [];
  return {
    planId: params.planId || null,
    baseCase: params.baseCase || null,
    scenarios: scenarios.map((s: any) => ({ name: s.name || 'Supplied scenario', portfolioValue: finiteNumber(s.portfolioValue), successProbability: finiteNumber(s.successProbability) })),
    source: 'supplied-input',
    notice: scenarios.length ? 'Projection values are copied from supplied scenarios.' : 'No projection scenarios were supplied; no projection was calculated.'
  };
}
