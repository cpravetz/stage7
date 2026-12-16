import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import {
  LEGAL_RESULT_SCHEMA,
  LEGAL_CONFIG_SCHEMA,
  CLAUSE_FAMILIES,
  FAMILY_PATTERNS,
  FAMILY_POSITIONS,
  DOCUMENT_TYPES,
  type ClauseFamily,
} from './document-production/types';
import { classify, countWords, normalizeWhitespace, findPlaceholders, blockedResponse, saveLegalRecord } from './document-production/helpers';
import { DRAFT_INPUT_SCHEMA, handleDraft } from './document-production/draft-handler';
import { REDLINE_INPUT_SCHEMA, handleRedline } from './document-production/redline-handler';
import { ANALYZE_INPUT_SCHEMA, handleAnalyze } from './document-production/analyze-handler';
import { FINALIZE_INPUT_SCHEMA, handleFinalize } from './document-production/finalize-handler';

/* ------------------------------------------------------------------ */
/* Sandbox preamble serialization                                     */
/* ------------------------------------------------------------------ */
// The executor runs handlers as plain JavaScript in a spawned node child
// with no host module scope (see createDeclarativeCodeSkill). Imports alone
// would leave the sandbox with undefined names. The factory's `preamble`
// option closes that gap: imported declarations are serialized into one
// source text — function declarations verbatim via Function.prototype.toString(),
// objects property-by-property, data constants as JSON — in dependency order.

function serFn(fn: any): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return 'const ' + fn.name + ' = ' + src + ';';
}

function serData(name: string, value: any): string {
  return 'const ' + name + ' = ' + JSON.stringify(value) + ';';
}

function serObj(name: string, value: Record<string, any>): string {
  const parts = Object.entries(value).map(([key, v]) =>
    JSON.stringify(key) + ': ' + (typeof v === 'function' ? String(v) : JSON.stringify(v))
  );
  return 'const ' + name + ' = {' + parts.join(', ') + '};';
}

const DOCUMENT_PRODUCTION_PREAMBLE = [
  // Types and constants (dependency order: data first, then functions)
  serData('CLAUSE_FAMILIES', CLAUSE_FAMILIES),
  serData('DOCUMENT_TYPES', DOCUMENT_TYPES),
  serObj('FAMILY_PATTERNS', FAMILY_PATTERNS),
  serObj('FAMILY_POSITIONS', FAMILY_POSITIONS),
  serData('LEGAL_RESULT_SCHEMA', LEGAL_RESULT_SCHEMA),
  serData('LEGAL_CONFIG_SCHEMA', LEGAL_CONFIG_SCHEMA),
  // Helpers
  serFn(classify),
  serFn(countWords),
  serFn(normalizeWhitespace),
  serFn(findPlaceholders),
  serFn(blockedResponse),
  serFn(saveLegalRecord),
  // Handlers
  serFn(handleDraft),
  serFn(handleRedline),
  serFn(handleAnalyze),
  serFn(handleFinalize),
].join('\n');

/* ------------------------------------------------------------------ */
/* legal-draft                                                         */
/* ------------------------------------------------------------------ */
export const DRAFT = createDeclarativeCodeSkill({
  id: 'legal-draft',
  name: 'Draft Legal Document',
  description:
    'Assembles a first-draft legal document from supplied parties, terms and document type, with every clause family it could not fill marked as requiring input. Produces a document for the lawyer to revise; it does not send or file anything.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: DRAFT_INPUT_SCHEMA,
  outputSchema: LEGAL_RESULT_SCHEMA,
  triggers: [],
  domainKnowledge:
    'Legal drafting: document structure by type, clause family sequencing, party and term capture, and marking the gaps that must be filled before a draft is reviewable',
  isSkill: false,
  manifest: { configSchema: LEGAL_CONFIG_SCHEMA, lowerOrderTools: [] },
  preamble: DOCUMENT_PRODUCTION_PREAMBLE,
  handler: async function handler(input, ctx) {
    return handleDraft(input, ctx);
  },
});

/* ------------------------------------------------------------------ */
/* legal-redline                                                       */
/* ------------------------------------------------------------------ */
export const REDLINE = createDeclarativeCodeSkill({
  id: 'legal-redline',
  name: 'Redline Document',
  description:
    'Compares an original and a proposed text, reports every changed clause family, and marks the risk variance each change carries against the practice position. Produces markup for a lawyer to work from; it does not send or file anything.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: REDLINE_INPUT_SCHEMA,
  outputSchema: LEGAL_RESULT_SCHEMA,
  triggers: [],
  domainKnowledge:
    'Contract comparison: clause family presence, removal and addition, risk variance weighting, and the limits of a presence test against a clause-by-clause review',
  isSkill: false,
  manifest: { configSchema: LEGAL_CONFIG_SCHEMA, lowerOrderTools: [] },
  preamble: DOCUMENT_PRODUCTION_PREAMBLE,
  handler: async function handler(input, ctx) {
    return handleRedline(input, ctx);
  },
});

/* ------------------------------------------------------------------ */
/* legal-analyze-clauses                                               */
/* ------------------------------------------------------------------ */
export const ANALYZE_CLAUSES = createDeclarativeCodeSkill({
  id: 'legal-analyze-clauses',
  name: 'Analyse Clauses',
  description:
    'Classifies supplied clause text into clause families, compares each against the practice position for that family, and scores the divergence. Reports from the text given; it does not read a contract store or fetch anything.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: ANALYZE_INPUT_SCHEMA,
  outputSchema: LEGAL_RESULT_SCHEMA,
  triggers: [],
  domainKnowledge:
    'Clause classification across the twelve contract families, comparison against the house position, and scoring divergence per family rather than per document',
  isSkill: false,
  manifest: { configSchema: LEGAL_CONFIG_SCHEMA, lowerOrderTools: [] },
  preamble: DOCUMENT_PRODUCTION_PREAMBLE,
  handler: async function handler(input, ctx) {
    return handleAnalyze(input, ctx);
  },
});

/* ------------------------------------------------------------------ */
/* legal-finalize                                                      */
/* ------------------------------------------------------------------ */
export const FINALIZE = createDeclarativeCodeSkill({
  id: 'legal-finalize',
  name: 'Finalize Document',
  description:
    'Takes reviewed document text, strips redline artefacts and drafting placeholders, and returns a clean reading copy. The output is a work product for the user to review and deliver themselves; nothing is sent, filed or executed.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: FINALIZE_INPUT_SCHEMA,
  outputSchema: LEGAL_RESULT_SCHEMA,
  triggers: [],
  domainKnowledge:
    'Document finalisation: redline artefact removal, drafting placeholder detection, and the reading copy a lawyer reviews before delivery',
  isSkill: false,
  manifest: { configSchema: LEGAL_CONFIG_SCHEMA, lowerOrderTools: [] },
  preamble: DOCUMENT_PRODUCTION_PREAMBLE,
  handler: async function handler(input, ctx) {
    return handleFinalize(input, ctx);
  },
});
