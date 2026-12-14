import {
  CLAUSE_FAMILIES,
  FAMILY_PATTERNS,
  FAMILY_POSITIONS,
  type ClauseFamily,
} from './types';
import { classify, countWords, blockedResponse, saveLegalRecord } from './helpers';

export const REDLINE_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    originalText: { type: 'string', description: 'The document as it stands', multiline: true },
    proposedText: { type: 'string', description: 'The counterparty or drafter\'s proposed text', multiline: true },
  },
  required: ['originalText', 'proposedText'],
};

export async function handleRedline(input: any, ctx: any) {
  const NL = '\n';
  const original = String(input.originalText || '');
  const proposed = String(input.proposedText || '');

  if (!original.trim() || !proposed.trim()) {
    return blockedResponse(
      'notice',
      'Nothing to compare',
      'Supply both originalText and proposedText.'
    );
  }

  const origFamilies = classify(original);
  const propFamilies = classify(proposed);

  // A family the counterparty dropped is the dangerous direction: the clause
  // is not stricter, it is gone.
  const removed = origFamilies.filter((f) => !propFamilies.includes(f));
  const added = propFamilies.filter((f) => !origFamilies.includes(f));
  const retained = origFamilies.filter((f) => propFamilies.includes(f));

  const origWords = countWords(original);
  const propWords = countWords(proposed);
  const delta = propWords - origWords;

  const lines: string[] = [];
  lines.push('Redline Summary');
  lines.push('===============');
  lines.push('');
  lines.push(`Original:  ${origWords} words, ${origFamilies.length} clause families`);
  lines.push(`Proposed:  ${propWords} words, ${propFamilies.length} clause families`);
  lines.push(`Net change: ${delta >= 0 ? '+' : ''}${delta} words`);
  lines.push('');

  if (removed.length) {
    lines.push('REMOVED BY THE PROPOSAL — these are the ones to push back on');
    for (const f of removed) lines.push(`  - ${f}: ${FAMILY_POSITIONS[f]}`);
    lines.push('');
  }
  if (added.length) {
    lines.push('ADDED BY THE PROPOSAL');
    for (const f of added) lines.push(`  - ${f}: ${FAMILY_POSITIONS[f]}`);
    lines.push('');
  }
  if (retained.length) {
    lines.push('RETAINED — still need a clause-by-clause read');
    for (const f of retained) lines.push(`  - ${f}`);
    lines.push('');
  }
  if (!removed.length && !added.length) {
    lines.push('No clause family changed presence. Wording within a family may still have');
    lines.push('moved; the family test is presence, not substance.');
    lines.push('');
  }

  lines.push('This is a presence comparison, not a clause-by-clause review. A family can');
  lines.push('survive the test and still have had its substance reversed.');

  // Risk variance: removal is the costly direction, so it carries the weight.
  const riskScore = Math.min(100, removed.length * 15 + added.length * 5);

  saveLegalRecord(ctx.store, 'legal-redlines', {
    removed,
    added,
    retained,
    deltaWords: delta,
    riskScore,
  });

  return {
    success: true,
    status: 'ok',
    data: {
      removedFamilies: removed,
      addedFamilies: added,
      retainedFamilies: retained,
      netWordDelta: delta,
      riskScore,
      riskBand: riskScore >= 45 ? 'high' : riskScore >= 15 ? 'moderate' : 'low',
      source: 'supplied-input',
    },
    error: null,
    present: [{ id: 'redline', title: 'Redline Summary', kind: 'text', body: lines.join(NL) }],
  };
}
