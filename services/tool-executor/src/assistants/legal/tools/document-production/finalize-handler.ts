import { blockedResponse, saveLegalRecord, findPlaceholders, normalizeWhitespace, countWords } from './helpers';

export const FINALIZE_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    documentText: { type: 'string', description: 'The reviewed document text', multiline: true },
    removeComments: {
      type: 'boolean',
      description: 'Strip reviewer comments as well as redline marks',
      default: true,
    },
  },
  required: ['documentText'],
};

export async function handleFinalize(input: any, ctx: any) {
  const NL = '\n';
  const original = String(input.documentText || '');

  if (!original.trim()) {
    return blockedResponse(
      'notice',
      'Nothing to finalise',
      'Supply documentText — the reviewed text.'
    );
  }

  // Placeholders that survived drafting are the last thing to catch: shipping a
  // document containing [REQUIRED: ...] or a TBD is the failure this catches.
  const placeholders = findPlaceholders(original);

  const stripped = original
    .split(NL)
    .filter((l) => {
      const t = l.trim();
      if (!t) return true;
      if (input.removeComments !== false && /^(>>|\/\*|<!--)/.test(t)) return false;
      return true;
    })
    .join(NL)
    .replace(/\[+\[|\]\+]/g, '[')
    // collapse the whitespace a hand-marked document accumulates
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const unresolved = findPlaceholders(stripped);

  const lines: string[] = [];
  lines.push('Final Reading Copy');
  lines.push('==================');
  lines.push('');
  lines.push(`Original: ${countWords(original)} words`);
  lines.push(`Final:    ${countWords(stripped)} words`);
  lines.push('');

  if (unresolved.length) {
    lines.push('UNRESOLVED PLACEHOLDERS — this document is not ready to send');
    const seen: Record<string, boolean> = {};
    for (const p of unresolved) {
      if (!seen[p]) {
        seen[p] = true;
        lines.push(`  ${p}`);
      }
    }
    lines.push('');
  } else {
    lines.push('No unresolved drafting placeholders were found.');
    lines.push('');
  }

  lines.push('');
  lines.push(stripped);

  saveLegalRecord(ctx.store, 'legal-finalized', {
    placeholdersRemoved: placeholders.length,
    unresolved: unresolved.length,
    wordCount: countWords(stripped),
  });

  return {
    success: unresolved.length === 0,
    status: unresolved.length === 0 ? 'ok' : 'blocked',
    data: {
      text: stripped,
      placeholdersRemoved: placeholders.length,
      unresolvedPlaceholders: unresolved,
      wordCount: countWords(stripped),
      readyToSend: unresolved.length === 0,
      source: 'supplied-input',
    },
    error: unresolved.length === 0 ? null : `${unresolved.length} unresolved drafting placeholder(s) remain.`,
    present: [{ id: 'final', title: 'Final Reading Copy', kind: 'text', body: lines.join(NL) }],
  };
}
