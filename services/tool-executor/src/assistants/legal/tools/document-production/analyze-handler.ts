import {
  CLAUSE_FAMILIES,
  FAMILY_PATTERNS,
  FAMILY_POSITIONS,
  type ClauseFamily,
} from './types';
import { classify, blockedResponse, saveLegalRecord } from './helpers';

export const ANALYZE_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    clauseText: { type: 'string', description: 'The clause text to analyse', multiline: true },
    targetStandard: {
      type: 'string',
      description: 'Standard to compare against; defaults to the house position in the contract playbook',
    },
  },
  required: ['clauseText'],
};

export async function handleAnalyze(input: any, ctx: any) {
  const NL = '\n';
  const text = String(input.clauseText || '');

  if (!text.trim()) {
    return blockedResponse(
      'notice',
      'Nothing to analyse',
      'Supply clauseText — the wording to be assessed.'
    );
  }

  const found = classify(text);
  const standard = String(input.targetStandard || 'house position in knowledge/contract-playbooks.md');
  const unspecified = found.length === 0;

  // One family carries the whole risk score when the clause is single-purpose;
  // a multi-family clause divides it, because each is read separately.
  const perFamily = found.length ? Math.round(100 / found.length) : 0;

  const lines: string[] = [];
  lines.push('Clause Analysis');
  lines.push('===============');
  lines.push('');
  lines.push(`Compared against: ${standard}`);
  lines.push('');

  if (unspecified) {
    lines.push('No clause family was recognised in this text. Either it is not a clause, or it');
    lines.push('is drafted unusually enough that automated classification is not safe to rely');
    lines.push('on. Read it by hand.');
  } else {
    for (const family of found) {
      lines.push(`${family.toUpperCase()}`);
      lines.push(`  risk: ${perFamily} of 100 (each family scored separately)`);
      lines.push(`  position: ${FAMILY_POSITIONS[family]}`);
      lines.push('');
    }
  }

  const result = {
    families: found,
    familyCount: found.length,
    riskScore: unspecified ? 0 : perFamily,
    riskBand: unspecified ? 'unclassified' : perFamily >= 50 ? 'high' : perFamily >= 25 ? 'moderate' : 'low',
    standard,
    source: 'supplied-input',
  };

  saveLegalRecord(ctx.store, 'legal-clause-analyses', result);

  return {
    success: true,
    status: unspecified ? 'not-connected' : 'ok',
    data: result,
    error: unspecified ? 'No clause family was recognised; the text was not scored.' : null,
    present: [{ id: 'analysis', title: 'Clause Analysis', kind: 'text', body: lines.join(NL) }],
  };
}
