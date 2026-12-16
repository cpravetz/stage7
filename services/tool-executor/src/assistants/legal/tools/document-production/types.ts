import { SchemaRecord } from '../../../../types';

export const LEGAL_RESULT_SCHEMA: SchemaRecord = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    status: { type: 'string' },
    data: { type: ['object', 'null'] },
    error: { type: ['string', 'null'] },
    present: {
      type: 'array',
      description: 'Pre-formatted, user-facing text blocks',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable identifier for the block' },
          title: { type: 'string', description: 'Optional heading shown above the block' },
          kind: { type: 'string', description: 'How to interpret the body' },
          body: { type: 'string', description: 'Pre-formatted plain text, rendered verbatim' },
        },
        required: ['id', 'body'],
      },
    },
  },
  required: ['success', 'status', 'data', 'error', 'present'],
};

export const LEGAL_CONFIG_SCHEMA: SchemaRecord = { type: 'object', properties: {} };

export const CLAUSE_FAMILIES = [
  'term-and-renewal',
  'termination',
  'liability',
  'indemnity',
  'ip-and-ownership',
  'confidentiality',
  'data-protection',
  'warranties',
  'payment',
  'regulatory',
  'change-control',
  'exit',
] as const;

export type ClauseFamily = (typeof CLAUSE_FAMILIES)[number];

export const FAMILY_PATTERNS: Record<ClauseFamily, RegExp> = {
  'term-and-renewal': /\b(term|renewal|renew|effective date|expiry|expiration|notice period)\b/i,
  termination: /\b(terminat|for cause|for convenience|cure period|rescind)\b/i,
  liability: /\b(liabilit|consequential|indirect loss|limitation of liability|liability cap|damages)\b/i,
  indemnity: /\b(indemnif|hold harmless|defend|defence)\b/i,
  'ip-and-ownership': /\b(intellectual property|ownership|work made for hire|assign|assignment|licen[cs]e)\b/i,
  confidentiality: /\b(confidential|non-disclosure|nda|proprietary)\b/i,
  'data-protection': /\b(gdpr|personal data|data protection|sub-processor|controller|processor|privacy)\b/i,
  warranties: /\b(warrant|disclaim|as is|remedy|service level|sla)\b/i,
  payment: /\b(payment|invoice|fees|price|indexation|set-off|net \d+)\b/i,
  regulatory: /\b(compliance|regulat|audit|soc ?2|hipaa|iso ?\d+|pci)\b/i,
  'change-control': /\b(change order|change control|scope change|price adjustment)\b/i,
  exit: /\b(exit|transition assistance|data return|termination assistance|migration)\b/i,
};

export const FAMILY_POSITIONS: Record<ClauseFamily, string> = {
  'term-and-renewal': 'Auto-renewal is acceptable; silence is not. Notice should be at least 30 days and the falling-due date recorded.',
  termination: 'Termination for cause should carry a cure period. Termination for convenience should be mutual, or fee-bearing and declining.',
  liability: 'The cap should be a multiple of 12 months of fees and not below required insurance. Excluding indirect and consequential loss is expected; no cap at all is an unallocated risk.',
  indemnity: 'Indemnities should be mutual where risk is comparable, with the indemnifying party controlling the defence. Survival stated in years.',
  'ip-and-ownership': 'Pre-existing IP stays with its creator under licence. Assignment of background IP is a finding.',
  confidentiality: 'Definition specific enough to exclude independently developed information. Duration stated; five years standard.',
  'data-protection': 'Roles stated, sub-processor changes notified with an objection right, breach notice within 72 hours for personal data.',
  warranties: 'Express warranty for a stated period with a repair/replace/refund ladder. Disclaimer acceptable only alongside it.',
  payment: 'Terms reflect supplier size; above 60 days from a small supplier is a commercial finding. Indexation on a published index.',
  regulatory: 'Every compliance covenant carries a remedy, an audit right and a termination trigger.',
  'change-control': 'Scope changes priced in advance, in writing, with a defined acceptance step.',
  exit: 'Data return in a usable format and transition assistance for a defined period where the vendor holds dependency.',
};

export const DOCUMENT_TYPES = [
  'nda',
  'msa',
  'sow',
  'dpa',
  'employment',
  'consulting',
  'lease',
  'licence',
] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];
