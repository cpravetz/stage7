import {
  SAFETY,
  DEFAULT_COACHING_TOPICS,
  DEFAULT_COMPETENCIES,
  DEFAULT_EQ_DIMENSIONS,
  PRESENCE_FACTORS,
  COMMUNICATION_DIMENSIONS,
  DEFAULT_COACHING_SUGGESTIONS,
  SUPPORTED_FOCUS_AREAS,
} from './constants';
import {
  leadershipFail,
  buildProfile,
  textMetrics,
} from './helpers';
import {
  handleCoaching,
  handleDecisionFramework,
} from './branch-coaching-decision';
import {
  handleLeadershipAssessment,
  handleEqAssessment,
  handlePresenceAnalyzer,
} from './branch-assessments';
import {
  handleCommunicationAnalyzer,
  handleCommunicationCoach,
} from './branch-communication';
import {
  leadershipAdvisoryHandler,
} from './handler-core';

function serFn(fn: Function): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

function serData(name: string, value: unknown): string {
  return 'const ' + name + ' = ' + JSON.stringify(value) + ';';
}

const LEADERSHIP_PREAMBLE = [
  serData('SAFETY', SAFETY),
  serData('DEFAULT_COACHING_TOPICS', DEFAULT_COACHING_TOPICS),
  serData('DEFAULT_COMPETENCIES', DEFAULT_COMPETENCIES),
  serData('DEFAULT_EQ_DIMENSIONS', DEFAULT_EQ_DIMENSIONS),
  serData('PRESENCE_FACTORS', PRESENCE_FACTORS),
  serData('COMMUNICATION_DIMENSIONS', COMMUNICATION_DIMENSIONS),
  serData('DEFAULT_COACHING_SUGGESTIONS', DEFAULT_COACHING_SUGGESTIONS),
  serData('SUPPORTED_FOCUS_AREAS', SUPPORTED_FOCUS_AREAS),
  serFn(leadershipFail),
  serFn(buildProfile),
  serFn(textMetrics),
  serFn(handleCoaching),
  serFn(handleDecisionFramework),
  serFn(handleLeadershipAssessment),
  serFn(handleEqAssessment),
  serFn(handlePresenceAnalyzer),
  serFn(handleCommunicationAnalyzer),
  serFn(handleCommunicationCoach),
  serFn(leadershipAdvisoryHandler),
].join('\n');

export { LEADERSHIP_PREAMBLE };
