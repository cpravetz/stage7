import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEntityStore, type Entity } from '../stores/entityStore';
import EntityWorkspace from './EntityWorkspace';

const originalEntityState = useEntityStore.getState();

function makeEntity(overrides: Partial<Entity> = {}): Entity {
  return {
    id: 'asst-memory',
    tenantId: 'tenant',
    name: 'Memory Assistant',
    description: '',
    type: 'assistant',
    status: 'ready',
    systemPrompt: '',
    tools: [],
    knowledge: [],
    transactionGuidance: [],
    metadata: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Entity;
}

const loadedMemory = {
  context: { favoriteColor: 'teal', lastInteraction: '2026-12-01T00:00:00.000Z' },
  notes: 'Prefers short answers.',
};

let putBodies: Array<Record<string, unknown>> = [];

function renderWorkspace(entity: Entity) {
  useEntityStore.setState({
    entities: [entity],
    selectedEntity: entity,
    fetchEntity: vi.fn().mockResolvedValue(undefined),
    selectEntity: useEntityStore.getState().selectEntity,
  });
  render(
    <MemoryRouter initialEntries={['/entity/asst-memory']}>
      <Routes>
        <Route path="/entity/:id" element={<EntityWorkspace />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('EntityWorkspace memory persistence', () => {
  beforeEach(() => {
    putBodies = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (path.endsWith('/skills')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ skills: [] }) };
      }
      if (path.endsWith('/tools')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ tools: [] }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ missions: [], approvals: [] }) };
    }));
  });

  afterEach(() => {
    cleanup();
    useEntityStore.setState(originalEntityState, true);
    vi.unstubAllGlobals();
  });

  it('memoryContext initializes from the loaded entity, not {}', () => {
    renderWorkspace(makeEntity({ memory: loadedMemory }));
    // Overview count derives from the entity memory immediately.
    const countBlock = screen.getByText('Memory Entries:').closest('div');
    expect(countBlock).toHaveTextContent('2');
    // Memory panel shows the loaded entries, not the empty state.
    fireEvent.click(screen.getByRole('button', { name: 'Memory' }));
    expect(screen.getByText('favoriteColor')).toBeInTheDocument();
    expect(screen.getByText('teal')).toBeInTheDocument();
    expect(screen.getByText('Prefers short answers.')).toBeInTheDocument();
  });

  it('Memory panel edits are included in the save PUT payload (memory survives refetch)', async () => {
    renderWorkspace(makeEntity({ memory: loadedMemory }));
    fireEvent.click(screen.getByRole('button', { name: 'Memory' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear Memory' }));
    // Save Changes lives on the Configuration tab — the real save path.
    fireEvent.click(screen.getByRole('button', { name: 'Configuration' }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    });

    await waitFor(() => expect(putBodies.length).toBeGreaterThan(0));
    const savedMemory = putBodies[0].memory as Record<string, unknown>;
    expect(savedMemory).toEqual({ context: {} });
  });

  it('an explicit Save Changes persists the loaded memory unchanged when not edited', async () => {
    renderWorkspace(makeEntity({ memory: loadedMemory }));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    });

    await waitFor(() => expect(putBodies.length).toBeGreaterThan(0));
    expect(putBodies[0].memory).toEqual(loadedMemory);
  });
});
