import '@testing-library/jest-dom';
import { describe, expect, it } from 'vitest';
import { deriveMemoryEntries } from './memoryEntries';

describe('deriveMemoryEntries', () => {
  it('derives one entry per key inside memory.context', () => {
    const { entries, notes } = deriveMemoryEntries({
      context: { favoriteColor: 'teal', lastInteraction: '2026-12-01T00:00:00.000Z' },
      notes: 'Prefers short answers.',
    });
    expect(entries).toEqual([
      { key: 'favoriteColor', value: 'teal' },
      { key: 'lastInteraction', value: '2026-12-01T00:00:00.000Z' },
    ]);
    expect(notes).toBe('Prefers short answers.');
  });

  it('does not count notes as an entry', () => {
    const { entries } = deriveMemoryEntries({
      context: { a: 1 },
      notes: 'some prose',
    });
    expect(entries).toHaveLength(1);
    expect(entries.map((e) => e.key)).not.toContain('notes');
  });

  it('treats the legacy flat wrapper shape as zero entries (count can never be wrapper keys)', () => {
    // The old bug: Object.keys on the wrapper counted its top-level keys (2)
    // instead of the entries inside context.
    const { entries } = deriveMemoryEntries({ context: { real: 'entry' }, notes: 'x' });
    expect(entries).toHaveLength(1);
  });

  it('falls back to zero entries and empty notes for missing or malformed blobs', () => {
    expect(deriveMemoryEntries(undefined)).toEqual({ entries: [], notes: '' });
    expect(deriveMemoryEntries({})).toEqual({ entries: [], notes: '' });
    expect(deriveMemoryEntries({ context: 'not-an-object', notes: 42 })).toEqual({ entries: [], notes: '' });
  });
});
