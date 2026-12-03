/**
 * Shared definition of an Assistant memory "entry".
 *
 * The entity's `memory` blob is a wrapper object — `{ context: {...}, notes: string }` —
 * where each key inside `context` is one memory entry and `notes` is free prose.
 * OverviewPanel's count and MemoryPanel's list must derive from this one helper so
 * the count and the rendered rows can never diverge.
 */
export interface MemoryBlob {
  context?: Record<string, unknown>;
  notes?: string;
}

export interface MemoryEntries {
  /** One per key inside memory.context — the only things counted as entries. */
  entries: Array<{ key: string; value: unknown }>;
  /** Free prose shown as its own row in the Memory panel, never counted. */
  notes: string;
}

export const deriveMemoryEntries = (memory: unknown): MemoryEntries => {
  const blob = (memory && typeof memory === 'object' ? memory : {}) as MemoryBlob;
  const context = blob.context && typeof blob.context === 'object' ? blob.context : {};
  return {
    entries: Object.entries(context).map(([key, value]) => ({ key, value })),
    notes: typeof blob.notes === 'string' ? blob.notes : '',
  };
};
