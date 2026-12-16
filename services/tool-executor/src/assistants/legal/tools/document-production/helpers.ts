import { CLAUSE_FAMILIES, FAMILY_PATTERNS, type ClauseFamily } from './types';

/** Classify text into clause families based on keyword patterns. */
export function classify(text: string): ClauseFamily[] {
  return CLAUSE_FAMILIES.filter((family) => FAMILY_PATTERNS[family].test(text));
}

/** Count words in text. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Normalize whitespace: collapse multiple spaces/tabs, normalize newlines. */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Find drafting placeholders in text. */
export function findPlaceholders(text: string): string[] {
  return text.match(/\[[A-Z][A-Z :_\-[\]/]*\]|\bTBD\b|\bTODO\b|\bXXX\b/gi) || [];
}

/** Create a standard blocked response. */
export function blockedResponse(
  id: string,
  title: string,
  body: string
): {
  success: false;
  status: 'blocked';
  data: null;
  error: string;
  present: Array<{ id: string; title: string; kind: 'text'; body: string }>;
} {
  return {
    success: false,
    status: 'blocked',
    data: null,
    error: body,
    present: [{ id, title, kind: 'text', body }],
  };
}

/** Save to legal store with timestamp. */
export function saveLegalRecord(store: any, collection: string, record: Record<string, unknown>): void {
  const existing = store.load(collection, []) || [];
  store.save(collection, [...existing, { ...record, createdAt: new Date().toISOString() }]);
}
