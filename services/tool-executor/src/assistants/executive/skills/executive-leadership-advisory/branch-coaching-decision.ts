// @ts-nocheck
import { DEFAULT_COACHING_TOPICS } from './constants';
import { leadershipFail } from './helpers';

export function handleCoaching(data: any, profile: any) {
  const topics = Array.isArray(data.topics) ? data.topics : DEFAULT_COACHING_TOPICS;
  const sessionCount = typeof data.sessionCount === 'number' ? data.sessionCount : 4;
  const selected = topics.slice(0, sessionCount);

  const lines: string[] = [
    'Coaching Plan',
    '=============',
    '',
    'Role: ' + (profile.role || 'unspecified'),
    'Level: ' + (profile.level || 'unspecified'),
    'Sessions planned: ' + selected.length,
    '',
    'Session topics:',
  ];

  selected.forEach(function (topic: any, i: number) {
    lines.push('  Session ' + (i + 1) + ': ' + String(topic));
    lines.push('     Focus: not set — define a specific focus for ' + String(topic));
    lines.push('     Preparation: not set — define pre-work for ' + String(topic));
    lines.push('     Desired outcome: not set — define the outcome for ' + String(topic));
    lines.push('');
  });

  lines.push('Strengths to leverage: ' + (profile.strengths.length ? profile.strengths.join(', ') : 'not specified'));
  lines.push('Development gaps to address: ' + (profile.gaps.length ? profile.gaps.join(', ') : 'not specified'));
  lines.push('Goals: ' + (profile.goals.length ? profile.goals.join(', ') : 'not specified'));
  lines.push('');
  lines.push('Note: Focus, preparation, and outcomes are left unset because they are yours to define.');

  const result = {
    focusArea: 'coaching',
    sessionCount: selected.length,
    topicsSupplied: topics.length,
    sessions: selected.map(function (t: any) {
      return { topic: String(t), focus: null, preparation: null, outcome: null };
    }),
    strengths: profile.strengths,
    gaps: profile.gaps,
    goals: profile.goals,
    context: profile,
  };
  return { lines: lines, result: result };
}

export function handleDecisionFramework(data: any, profile: any, ctx: any) {
  const decision = data.decision || '';
  const options = Array.isArray(data.options) ? data.options : [];
  const criteria = Array.isArray(data.criteria) ? data.criteria : [];

  if (!decision && !options.length) {
    return {
      failResult: leadershipFail(ctx, 'not-connected', 'Not connected: no decision or options provided for analysis', 'Input required', {
        data: { focusArea: 'decision-framework', missing: ['decision', 'options'] },
      }),
    };
  }

  const lines: string[] = [
    'Decision Framework Analysis',
    '===========================',
    '',
    'Decision: ' + (decision || 'unspecified'),
    'Options (' + options.length + '):',
  ];

  if (options.length > 0) {
    options.forEach(function (opt: any, i: number) {
      const label = opt && opt.label ? String(opt.label) : String(opt);
      const description = opt && opt.description ? String(opt.description) : '';
      lines.push('  ' + (i + 1) + '. ' + label + (description ? ' — ' + description : ''));
    });
  } else {
    lines.push('  No options provided');
  }
  lines.push('');

  if (criteria.length > 0) {
    lines.push('Evaluation criteria (' + criteria.length + '):');
    criteria.forEach(function (c: any, i: number) {
      lines.push('  ' + (i + 1) + '. ' + String(c));
    });
    lines.push('');
  } else {
    lines.push('No evaluation criteria specified. Supply criteria for a structured comparison.');
    lines.push('');
  }

  lines.push('Recommended next steps:');
  lines.push('  1. Define or confirm evaluation criteria with weights');
  lines.push('  2. Score each option against each criterion');
  lines.push('  3. Calculate weighted scores');
  lines.push('  4. Identify risks and mitigation for top option');
  lines.push('  5. Define decision deadline and reversibility');
  lines.push('');
  lines.push('Note: This framework structures the decision. Scoring requires your judgment; no option');
  lines.push('is recommended here and none was preferred automatically.');

  const result = {
    focusArea: 'decision-framework',
    decision: decision,
    options: options,
    criteria: criteria,
    scored: false,
    recommendation: null,
    context: profile,
  };
  return { lines: lines, result: result };
}
