import { NL } from '../constants';
import { resolveOperation } from './resolve-operation';
import { searchResearch } from './search-research';
import { getDocument } from './document';
import {
  getAnalystEstimates,
  getEarningsCalendar,
  getEsgScores,
  monitorAlerts,
} from './providers';
import { createFinancialPlan, runProjection } from './planning';
import { buildPresent } from './build-present';
import { finiteNumber } from './helpers';

export async function mainHandler(input: Record<string, unknown>, ctx: any) {
  const store = ctx.store.load('research-planning', []);
  const suppliedDocuments = Array.isArray(input.documents) ? input.documents : [];

  let action = 'unspecified';
  try {
    action = resolveOperation(input as Record<string, unknown>);
    let result: any;
    switch (action) {
      case 'search':
        result = await searchResearch(ctx, input, suppliedDocuments);
        break;
      case 'get-document':
        result = await getDocument(input, suppliedDocuments);
        break;
      case 'get-analyst-estimates':
        result = await getAnalystEstimates(input);
        break;
      case 'get-earnings-calendar':
        result = await getEarningsCalendar(input);
        break;
      case 'get-esg-scores':
        result = await getEsgScores(input);
        break;
      case 'monitor-alerts':
        result = await monitorAlerts(input);
        break;
      case 'create-plan':
        result = await createFinancialPlan(input);
        break;
      case 'update-plan':
      case 'run-projection':
      case 'scenario-comparison':
        result = await runProjection(input);
        break;
      case 'tax-optimization':
        result = { strategies: Array.isArray(input.strategies) ? input.strategies : [], estimatedSavings: finiteNumber(input.estimatedSavings), source: 'supplied-input', notice: 'Strategies and savings are returned only when supplied by the caller; no tax provider is connected.' };
        break;
      case 'estate-analysis':
        result = { estateTaxExposure: finiteNumber(input.estateTaxExposure), recommendedActions: Array.isArray(input.recommendedActions) ? input.recommendedActions : [], source: 'supplied-input', notice: 'No estate-planning provider is connected; no analysis was produced beyond supplied values.' };
        break;
      case 'retirement-readiness':
        result = { readinessScore: finiteNumber(input.readinessScore), gap: finiteNumber(input.gap), recommendations: Array.isArray(input.recommendations) ? input.recommendations : [], source: 'supplied-input', notice: 'No retirement-planning provider is connected; no score, gap, or recommendations were inferred.' };
        break;
      case 'goal-tracking':
        result = { goals: Array.isArray(input.goals) ? input.goals : [], source: 'supplied-input', notice: 'Goal status is reported only from supplied goal records.' };
        break;
      default:
        throw new Error('Unknown action: ' + action);
    }
    const record = { id: 'rp_' + Date.now(), action, input, result, createdAt: new Date().toISOString() };
    store.push(record);
    ctx.store.save('research-planning', store);
    result.storePath = ctx.store.getFilePath('research-planning');
    const present = buildPresent(action, result, input);
    const runStatus = (action === 'search' && result && result.status) ? result.status : 'ok';
    const runError = (action === 'search' && result && result.runError) ? result.runError : null;
    const runSuccess = runStatus === 'ok' || runStatus === 'no-results' || runStatus === 'partial';
    return { success: runSuccess, status: runStatus, data: result, error: runError, present: present };
  } catch (error) {
    const msg = ((error as any) && (error as any).message) ? (error as any).message : String(error);
    return { success: false, status: 'error', data: null, error: msg, present: [{
      id: 'error',
      title: 'Error',
      kind: 'text',
      body: 'Research & Planning action "' + (action || '(unspecified)') + '" failed: ' + msg
    }] };
  }
}
