import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationPanel } from './ConfigurationPanel';

afterEach(() => cleanup());

const baseProps = {
  editingSystemPrompt: 'Be helpful.',
  setEditingSystemPrompt: vi.fn(),
  transactionGuidanceEntries: [],
  transactionInput: '',
  setTransactionInput: vi.fn(),
  addTransactionGuidance: vi.fn(),
  removeTransactionGuidance: vi.fn(),
  knowledgeEntries: [],
  knowledgeTitle: '',
  setKnowledgeTitle: vi.fn(),
  knowledgeContent: '',
  setKnowledgeContent: vi.fn(),
  knowledgeSource: '',
  setKnowledgeSource: vi.fn(),
  addKnowledgeEntry: vi.fn(),
  removeKnowledgeEntry: vi.fn(),
  metadataConfig: {},
  setMetadataConfig: vi.fn(),
  saving: false,
  saveError: null,
  saveConfiguration: vi.fn(),
};

describe('ConfigurationPanel Assistant Configuration', () => {
  it('hides seeded catalog keys but shows editable ones with their description', () => {
    render(
      <ConfigurationPanel
        {...baseProps}
        metadataConfig={{ category: 'career', catalog: 'canonical', source: 'tool-executor-canonical-skills', maxIterations: '12' }}
      />,
    );

    expect(screen.getByLabelText('Max Iterations')).toHaveValue('12');
    expect(screen.getByText(/Maximum Brain\/tool iterations per run/)).toBeInTheDocument();
    // Seeded origin keys are mentioned in the hint, never rendered as value rows.
    expect(screen.queryByLabelText('Category')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Catalog')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Source')).not.toBeInTheDocument();
  });

  it('renders structured metadata values as read-only JSON instead of "[object Object]"', () => {
    render(
      <ConfigurationPanel
        {...baseProps}
        metadataConfig={{ learning: { enabled: true, allowInlineProbes: false } }}
      />,
    );

    const field = screen.getByLabelText('learning (managed automatically)');
    expect(field).toHaveValue('{"enabled":true,"allowInlineProbes":false}');
    expect(field).toHaveAttribute('readonly');
    expect(screen.queryByDisplayValue('[object Object]')).not.toBeInTheDocument();
  });

  it('adds a new metadata key through the Add Key button', () => {
    const setMetadataConfig = vi.fn();
    render(<ConfigurationPanel {...baseProps} setMetadataConfig={setMetadataConfig} />);

    fireEvent.change(screen.getByLabelText('New metadata key'), { target: { value: 'maxIterations' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Key' }));

    expect(setMetadataConfig).toHaveBeenCalledTimes(1);
    const updater = setMetadataConfig.mock.calls[0][0] as (prev: Record<string, unknown>) => Record<string, unknown>;
    expect(updater({ category: 'career' })).toEqual({ category: 'career', maxIterations: '' });
  });
});
