// @ts-nocheck
import { COMMUNICATION_DIMENSIONS, DEFAULT_COACHING_SUGGESTIONS } from './constants';
import { leadershipFail, textMetrics } from './helpers';

export function handleCommunicationAnalyzer(data: any, profile: any, ctx: any) {
  const text = data.text || data.transcript || '';
  const dimensions = COMMUNICATION_DIMENSIONS;

  if (!text.trim()) {
    return {
      failResult: leadershipFail(ctx, 'not-connected', 'Not connected: no text or transcript provided for communication analysis', 'Input required', {
        data: { focusArea: 'communication-analyzer', missing: ['text', 'transcript'] },
      }),
    };
  }

  // Derived strictly from the supplied text; these counts carry no quality judgement.
  const metrics = textMetrics(text);
  const wordCount = metrics.wordCount;
  const sentenceCount = metrics.sentenceCount;
  const avgWordsPerSentence = metrics.avgWordsPerSentence;
  const paragraphCount = metrics.paragraphCount;

  const lines: string[] = [
    'Communication Analysis',
    '======================',
    '',
    'Channel: ' + (data.channel || 'unspecified'),
    'Audience: ' + (data.audience || 'unspecified'),
    '',
    'Text metrics (derived from your text):',
    '  Word count: ' + wordCount,
    '  Sentence count: ' + sentenceCount,
    '  Avg words/sentence: ' + avgWordsPerSentence,
    '  Paragraph count: ' + paragraphCount,
    '',
    'Dimension framework (requires your assessment):',
  ];

  dimensions.forEach(function (d: string, i: number) {
    lines.push('  ' + (i + 1) + '. ' + d + ': not rated (supply 1-10 with specific examples from the text)');
  });

  lines.push('');
  lines.push('Text excerpt (first 500 chars):');
  lines.push(text.slice(0, 500) + (text.length > 500 ? '...' : ''));
  lines.push('');
  lines.push('Note: Dimension ratings require human judgment. The metrics above are computed from the');
  lines.push('supplied text only; no dimension was scored here.');

  const result = {
    focusArea: 'communication-analyzer',
    channel: data.channel || null,
    audience: data.audience || null,
    text: text,
    dimensions: dimensions,
    ratings: {},
    metrics: {
      wordCount: wordCount,
      sentenceCount: sentenceCount,
      avgWordsPerSentence: avgWordsPerSentence,
      paragraphCount: paragraphCount,
    },
    context: profile,
  };
  return { lines: lines, result: result };
}

export function handleCommunicationCoach(data: any, profile: any, ctx: any) {
  const message = data.message || data.draft || '';
  const channel = data.channel || 'unknown';
  const audience = data.audience || '';
  const suggestions = Array.isArray(data.suggestions) ? data.suggestions : DEFAULT_COACHING_SUGGESTIONS;

  if (!message.trim()) {
    return {
      failResult: leadershipFail(ctx, 'not-connected', 'Not connected: no message or draft provided for coaching', 'Input required', {
        data: { focusArea: 'communication-coach', missing: ['message', 'draft'] },
      }),
    };
  }

  const metrics = textMetrics(message);
  const wordCount = metrics.wordCount;
  const sentenceCount = metrics.sentenceCount;

  const lines: string[] = [
    'Communication Coaching',
    '======================',
    '',
    'Channel: ' + channel,
    'Audience: ' + (audience || 'unspecified'),
    'Message length: ' + wordCount + ' words, ' + sentenceCount + ' sentences',
    '',
    'Message:',
    message,
    '',
    'Coaching suggestions:',
  ];

  suggestions.forEach(function (s: any, i: number) { lines.push('  ' + (i + 1) + '. ' + String(s)); });

  lines.push('');
  lines.push('Quick checks:');
  lines.push('  - Opening: Does the first sentence state the purpose?');
  lines.push('  - Audience: Is the language appropriate for ' + (audience || 'the intended audience') + '?');
  lines.push('  - Tone: Is the tone constructive and professional?');
  lines.push('  - Call to action: Is the desired response clear?');
  lines.push('  - Length: ' + (wordCount > 200 ? 'Consider condensing' : wordCount < 50 ? 'Consider adding context' : 'Appropriate length'));
  lines.push('');
  lines.push('Note: Suggestions are general guidelines. Context-specific coaching requires your');
  lines.push('judgment; no rewrite of your message was produced.');

  const result = {
    focusArea: 'communication-coach',
    message: message,
    channel: channel,
    audience: audience || null,
    suggestions: suggestions,
    rewrittenMessage: null,
    metrics: { wordCount: wordCount, sentenceCount: sentenceCount },
    context: profile,
  };
  return { lines: lines, result: result };
}
