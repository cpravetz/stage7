// @ts-nocheck
import { SUPPORTED_FOCUS_AREAS } from './constants';
import { leadershipFail, buildProfile } from './helpers';
import { handleCoaching, handleDecisionFramework } from './branch-coaching-decision';
import { handleLeadershipAssessment, handleEqAssessment, handlePresenceAnalyzer } from './branch-assessments';
import { handleCommunicationAnalyzer, handleCommunicationCoach } from './branch-communication';

export async function leadershipAdvisoryHandler(input: any, ctx: any) {
  const data: any = input && typeof input === 'object' ? input : {};
  const focusArea = data.focusArea || 'coaching';
  const profile: any = buildProfile(data);

  let result: any = null;
  let lines: string[] = [];

  switch (focusArea) {
    case 'coaching': {
      const outcome = handleCoaching(data, profile);
      lines = outcome.lines;
      result = outcome.result;
      break;
    }

    case 'decision-framework': {
      const outcome = handleDecisionFramework(data, profile, ctx);
      if (outcome.failResult) return outcome.failResult;
      lines = outcome.lines;
      result = outcome.result;
      break;
    }

    case 'leadership-assessment': {
      const outcome = handleLeadershipAssessment(data, profile);
      lines = outcome.lines;
      result = outcome.result;
      break;
    }

    case 'eq-assessment': {
      const outcome = handleEqAssessment(data, profile);
      lines = outcome.lines;
      result = outcome.result;
      break;
    }

    case 'presence-analyzer': {
      const outcome = handlePresenceAnalyzer(data, profile);
      lines = outcome.lines;
      result = outcome.result;
      break;
    }

    case 'communication-analyzer': {
      const outcome = handleCommunicationAnalyzer(data, profile, ctx);
      if (outcome.failResult) return outcome.failResult;
      lines = outcome.lines;
      result = outcome.result;
      break;
    }

    case 'communication-coach': {
      const outcome = handleCommunicationCoach(data, profile, ctx);
      if (outcome.failResult) return outcome.failResult;
      lines = outcome.lines;
      result = outcome.result;
      break;
    }

    default:
      return leadershipFail(ctx, 'error', 'Unknown focusArea: ' + focusArea, 'Invalid focusArea', {
        data: {
          focusArea: focusArea,
          supported: SUPPORTED_FOCUS_AREAS,
        },
      });
  }

  // History is a convenience only: an unreachable store never costs the caller their report.
  const stored = ctx.store.load('leadership-advisory', []);
  const history: any[] = Array.isArray(stored) ? stored : [];
  history.push(Object.assign({ createdAt: new Date().toISOString() }, result));
  ctx.store.save('leadership-advisory', history);

  return {
    success: true,
    status: 'ok',
    data: Object.assign(
      { persisted: true, storeKey: 'leadership-advisory', recordCount: history.length, storePath: ctx.store.getFilePath('leadership-advisory') },
      result,
    ),
    error: null,
    present: [ctx.render.text('leadership-advisory', 'Leadership advisory', lines)],
  };
}
