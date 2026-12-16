import { SchemaProps } from '../../../../adk/code-skill-factory';
import {
  CLAUSE_FAMILIES,
  FAMILY_PATTERNS,
  FAMILY_POSITIONS,
  DOCUMENT_TYPES,
  type ClauseFamily,
  type DocumentType,
} from './types';
import { classify, countWords, blockedResponse, saveLegalRecord } from './helpers';

export const DRAFT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    documentType: {
      type: 'string',
      enum: DOCUMENT_TYPES,
      description: 'Type of document to draft',
    },
    partyDetails: {
      type: 'object',
      description: 'The parties: name, role, address, jurisdiction for each',
    },
    terms: {
      type: 'object',
      description: 'Supplied commercial terms: dates, fees, notice periods and any special terms',
    },
    clauses: {
      type: 'array',
      items: { type: 'string' },
      description: 'Extra clause text to include verbatim',
    },
    dryRun: SchemaProps.boolean({ description: 'Report the structure without generating the draft' }),
  },
  required: ['documentType'],
};

export async function handleDraft(input: any, ctx: any) {
  const NL = '\n';
  const documentType = String(input.documentType || '').trim();

  if (!documentType) {
    return blockedResponse(
      'notice',
      'Nothing to draft',
      'Supply a documentType — one of: nda, msa, sow, dpa, employment, consulting, lease, licence.'
    );
  }

  const parties = (input.partyDetails || {}) as Record<string, unknown>;
  const terms = (input.terms || {}) as Record<string, unknown>;
  const partyNames = Object.keys(parties).filter((k) => parties[k]);
  const supplied = Object.keys(terms).filter((k) => terms[k] != null && terms[k] !== '');

  const lines: string[] = [];
  lines.push(`Draft ${documentType.toUpperCase()}`);
  lines.push('='.repeat(`Draft ${documentType.toUpperCase()}`.length));
  lines.push('');

  if (input.dryRun !== false) {
    lines.push('Structure only — no clause text generated (dry run).');
    lines.push('');
    lines.push('Clause families this document will need:');
    for (const family of CLAUSE_FAMILIES) {
      const covered = FAMILY_PATTERNS[family].test(Object.keys(terms).join(' ')) ? ' (term supplied)' : '';
      lines.push(`  - ${family}${covered}`);
    }
  } else {
    lines.push('This is a working draft for review. It is not advice and has not been checked');
    lines.push('against the counterparty paper, which governs where the two differ.');
    lines.push('');

    if (partyNames.length) {
      lines.push('PARTIES');
      for (const name of partyNames) {
        const detail = parties[name];
        lines.push(`  ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
      }
      lines.push('');
    } else {
      lines.push('PARTIES');
      lines.push('  [REQUIRED: party names, roles and jurisdictions were not supplied]');
      lines.push('');
    }

    lines.push('TERMS');
    if (supplied.length) {
      for (const key of supplied) {
        lines.push(`  ${key}: ${JSON.stringify(terms[key])}`);
      }
    } else {
      lines.push('  [REQUIRED: no commercial terms were supplied]');
    }
    lines.push('');

    lines.push('CLAUSES');
    for (const family of CLAUSE_FAMILIES) {
      const suppliedTerm = supplied.find((k) => FAMILY_PATTERNS[family].test(k));
      if (suppliedTerm) {
        lines.push(`  ${family} — from supplied term "${suppliedTerm}": ${JSON.stringify(terms[suppliedTerm])}`);
      } else {
        lines.push(`  ${family} — [REQUIRED: no term supplied] position: ${FAMILY_POSITIONS[family]}`);
      }
    }
    lines.push('');

    if (Array.isArray(input.clauses) && input.clauses.length) {
      lines.push('SUPPLIED CLAUSE TEXT');
      input.clauses.forEach((c: unknown, i: number) => {
        lines.push(`  ${i + 1}. ${String(c)}`);
      });
      lines.push('');
    }
  }

  const missing = CLAUSE_FAMILIES.filter((f) => !supplied.some((k) => FAMILY_PATTERNS[f].test(k))).length;

  saveLegalRecord(ctx.store, 'legal-drafts', {
    documentType,
    partyNames,
    suppliedTerms: supplied,
    missingFamilies: missing,
  });

  return {
    success: true,
    status: input.dryRun === false ? 'ok' : 'dry-run',
    data: {
      documentType,
      partyNames,
      suppliedTerms: supplied,
      requiredInput: missing,
      familiesCovered: CLAUSE_FAMILIES.length - missing,
      source: 'supplied-input',
    },
    error: null,
    present: [{ id: 'draft', title: `Draft ${documentType.toUpperCase()}`, kind: 'text', body: lines.join(NL) }],
  };
}
