// @ts-nocheck
import { DEFAULT_COMPETENCIES, DEFAULT_EQ_DIMENSIONS, PRESENCE_FACTORS } from './constants';

export function handleLeadershipAssessment(data: any, profile: any) {
  const competencies = Array.isArray(data.competencies) ? data.competencies : DEFAULT_COMPETENCIES;

  const lines: string[] = [
    'Leadership Competency Assessment',
    '================================',
    '',
    'Role: ' + (profile.role || 'unspecified'),
    'Level: ' + (profile.level || 'unspecified'),
    'Competencies assessed: ' + competencies.length,
    '',
    'Assessment framework:',
  ];

  competencies.forEach(function (c: any, i: number) {
    lines.push('  ' + (i + 1) + '. ' + String(c));
    lines.push('     Self-Rating: not provided (supply 1-10 scale)');
    lines.push('     Target Rating: not provided (supply 1-10 scale)');
    lines.push('     Evidence: not provided — supply specific examples demonstrating ' + String(c));
    lines.push('');
  });

  lines.push('Strengths identified: ' + (profile.strengths.length ? profile.strengths.join(', ') : 'not specified'));
  lines.push('Development gaps: ' + (profile.gaps.length ? profile.gaps.join(', ') : 'not specified'));
  lines.push('');
  lines.push('Note: Ratings and evidence must be supplied for a complete assessment. None were invented here.');

  const result = {
    focusArea: 'leadership-assessment',
    competencies: competencies.map(function (c: any) {
      return { name: String(c), selfRating: null, targetRating: null, evidence: [] };
    }),
    strengths: profile.strengths,
    gaps: profile.gaps,
    context: profile,
  };
  return { lines: lines, result: result };
}

export function handleEqAssessment(data: any, profile: any) {
  const dimensions = Array.isArray(data.dimensions) ? data.dimensions : DEFAULT_EQ_DIMENSIONS;

  const lines: string[] = [
    'Emotional Intelligence Assessment',
    '=================================',
    '',
    'Role: ' + (profile.role || 'unspecified'),
    'Dimensions assessed: ' + dimensions.length,
    '',
    'Assessment framework:',
  ];

  dimensions.forEach(function (d: any, i: number) {
    lines.push('  ' + (i + 1) + '. ' + String(d));
    lines.push('     Score: not provided (supply 1-10 or a validated instrument score)');
    lines.push('     Descriptor: not provided — describe behavioral indicators for ' + String(d));
    lines.push('');
  });

  lines.push('Note: Scores and behavioral descriptors must be supplied or obtained from a validated EQ');
  lines.push('instrument. No score was estimated for you.');

  const result = {
    focusArea: 'eq-assessment',
    dimensions: dimensions.map(function (d: any) {
      return { name: String(d), score: null, descriptor: null };
    }),
    context: profile,
  };
  return { lines: lines, result: result };
}

export function handlePresenceAnalyzer(data: any, profile: any) {
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  const factors = PRESENCE_FACTORS;

  const lines: string[] = [
    'Executive Presence Analysis',
    '===========================',
    '',
    'Role: ' + (profile.role || 'unspecified'),
    'Sessions analyzed: ' + sessions.length,
    'Presence factors: ' + factors.join(', '),
    '',
  ];

  if (sessions.length > 0) {
    lines.push('Session data provided:');
    sessions.forEach(function (s: any, i: number) {
      const topic = s && s.topic ? String(s.topic) : 'Session ' + (i + 1);
      const description = s && s.description ? String(s.description) : '';
      lines.push('  ' + (i + 1) + '. ' + topic + (description ? ' — ' + description : ''));
    });
    lines.push('');
    lines.push('Factor analysis (requires observation data):');
    factors.forEach(function (f: string) {
      lines.push('  ' + f + ': not assessed (supply observation notes per session)');
    });
  } else {
    lines.push('No session data provided. Supply session recordings, transcripts, or observer notes for analysis.');
    lines.push('');
    lines.push('Framework for analysis when data is available:');
    factors.forEach(function (f: string) {
      lines.push('  ' + f + ': not rated (supply a 1-10 rating with specific behavioral observations)');
    });
  }

  lines.push('');
  lines.push('Note: Presence analysis requires observational data. This framework structures the');
  lines.push('assessment and reports no presence rating of its own.');

  const result = {
    focusArea: 'presence-analyzer',
    sessionCount: sessions.length,
    sessions: sessions,
    factors: factors,
    ratings: {},
    context: profile,
  };
  return { lines: lines, result: result };
}
