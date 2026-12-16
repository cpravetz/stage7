import {
  BLOOM_LEVELS,
  BLOOMS_VERBS,
  ACTIVITY_TEMPLATES,
  MULTIMEDIA_DEFINITIONS,
  DEFAULT_MULTIMEDIA_FALLBACK,
  INTEGRATION_POINTS,
  ACCESSIBILITY_FEATURES,
  SUPPORTED_TASKS,
  CONTENT_FORMATS,
  QUIZ_TYPES,
  DIFFICULTY_LEVELS,
  ACTIVITY_TYPES,
} from './constants';
import {
  parseFraction,
  fractionTokens,
  parseChoiceValue,
  fractionsEqual,
  compareFractions,
  subtractFractions,
  multiplyFractions,
  divideFractions,
  evaluateMultiplyDivide,
} from './fraction-helpers';
import {
  hasPlaceholder,
  verifyUniqueChoice,
  validateGeneratedQuiz,
  normalizeGeneratedQuiz,
} from './quiz-validation';
import {
  handleLessonPlan,
  handleQuiz,
  handleActivity,
  handleContent,
  handleMultimedia,
  mainHandler,
} from './handler-core';

function serFn(fn: Function): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

function serData(name: string, value: unknown): string {
  return 'const ' + name + ' = ' + JSON.stringify(value) + ';';
}

function serObj(name: string, value: Record<string, unknown>): string {
  const parts = Object.entries(value).map(([key, v]) => JSON.stringify(key) + ': ' + (typeof v === 'function' ? String(v) : JSON.stringify(v)));
  return 'const ' + name + ' = {' + parts.join(', ') + '};';
}

const EDUCATION_PREAMBLE = [
  serData('BLOOM_LEVELS', BLOOM_LEVELS),
  serObj('BLOOMS_VERBS', BLOOMS_VERBS),
  serObj('ACTIVITY_TEMPLATES', ACTIVITY_TEMPLATES),
  serData('MULTIMEDIA_DEFINITIONS', MULTIMEDIA_DEFINITIONS),
  serData('DEFAULT_MULTIMEDIA_FALLBACK', DEFAULT_MULTIMEDIA_FALLBACK),
  serData('INTEGRATION_POINTS', INTEGRATION_POINTS),
  serData('ACCESSIBILITY_FEATURES', ACCESSIBILITY_FEATURES),
  serData('SUPPORTED_TASKS', SUPPORTED_TASKS),
  serData('CONTENT_FORMATS', CONTENT_FORMATS),
  serData('QUIZ_TYPES', QUIZ_TYPES),
  serData('DIFFICULTY_LEVELS', DIFFICULTY_LEVELS),
  serData('ACTIVITY_TYPES', ACTIVITY_TYPES),
  serFn(parseFraction),
  serFn(fractionTokens),
  serFn(parseChoiceValue),
  serFn(fractionsEqual),
  serFn(compareFractions),
  serFn(subtractFractions),
  serFn(multiplyFractions),
  serFn(divideFractions),
  serFn(evaluateMultiplyDivide),
  serFn(hasPlaceholder),
  serFn(verifyUniqueChoice),
  serFn(validateGeneratedQuiz),
  serFn(normalizeGeneratedQuiz),
  serFn(handleLessonPlan),
  serFn(handleQuiz),
  serFn(handleActivity),
  serFn(handleContent),
  serFn(handleMultimedia),
  serFn(mainHandler),
].join('\n');

export { EDUCATION_PREAMBLE };
