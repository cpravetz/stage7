import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryPanel } from './MemoryPanel';

afterEach(() => cleanup());

describe('MemoryPanel entry rendering', () => {
  it('renders each memory.context key as one row plus notes as its own row', () => {
    render(
      <MemoryPanel
        memoryContext={{
          context: { favoriteColor: 'teal', lastInteraction: '2026-12-01T00:00:00.000Z' },
          notes: 'Prefers short answers.',
        }}
        setMemoryContext={vi.fn()}
      />,
    );

    expect(screen.getByText('favoriteColor')).toBeInTheDocument();
    expect(screen.getByText('teal')).toBeInTheDocument();
    expect(screen.getByText('lastInteraction')).toBeInTheDocument();
    // notes renders as a row but is not a memory entry
    expect(screen.getByText('notes')).toBeInTheDocument();
    expect(screen.getByText('Prefers short answers.')).toBeInTheDocument();
  });

  it('shows the empty state only when there are no entries and no notes', () => {
    render(
      <MemoryPanel
        memoryContext={{ context: {}, notes: '' }}
        setMemoryContext={vi.fn()}
      />,
    );
    expect(screen.getByText('No memory persisted.')).toBeInTheDocument();
  });

  it('Update Timestamp adds a context entry (not a wrapper key) and keeps existing entries', () => {
    const setMemoryContext = vi.fn();
    render(
      <MemoryPanel
        memoryContext={{ context: { favoriteColor: 'teal' }, notes: '' }}
        setMemoryContext={setMemoryContext}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Update Timestamp' }));
    const next = setMemoryContext.mock.calls[0][0] as Record<string, unknown>;
    const context = next.context as Record<string, unknown>;
    expect(context.favoriteColor).toBe('teal');
    expect(typeof context.lastInteraction).toBe('string');
    // The old bug wrote lastInteraction as a wrapper key, invisible to the count.
    expect(Object.keys(next).filter((k) => k !== 'context' && k !== 'notes')).toEqual([]);
  });

  it('Clear Memory empties the context (and the Overview count with it)', () => {
    const setMemoryContext = vi.fn();
    render(
      <MemoryPanel
        memoryContext={{ context: { favoriteColor: 'teal' }, notes: 'prose' }}
        setMemoryContext={setMemoryContext}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear Memory' }));
    expect(setMemoryContext.mock.calls[0][0]).toEqual({ context: {} });
  });
});
