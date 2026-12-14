/**
 * Event constants — shared constants for the ADK event system.
 */

export const COMPLETION_EVENT_SUFFIX = '.completed';

const NAMESPACE_SEPARATOR = '.';

export const STORE_WRITE_LOG = '.stage7-store-writes.json';

export const LOOP_MARKER = '.stage7-loop.json';

export const MAX_EVENT_LOOP_DEPTH = 3;

const INTERNAL_STORE_KEYS: ReadonlySet<string> = new Set();

const COLLECTION_NOUNS: Readonly<Record<string, string>> = {
  'applications/tracking': 'application',
  'listings/default': 'job-listing',
  'listings/discovery-ledger': 'discovery run',
  characters: 'character',
  leads: 'lead',
  profiles: 'profile',
  screening: 'screening',
  templates: 'template',
  tickets: 'ticket',
  cdsPath: 'clinical-decision',
  outPath: 'template',
  rankPath: 'ranking',
  trackingPath: 'pipeline-tracking',
};

export { NAMESPACE_SEPARATOR, INTERNAL_STORE_KEYS, COLLECTION_NOUNS };
