import '@testing-library/jest-dom';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEntityStore, type Entity } from '../stores/entityStore';
import EntityWorkspace from './EntityWorkspace';
import { resetAuxConfigCache } from '../utils/auxConfig';

// OD-39 D1: the AUX tab must render for exactly the career and songwriter
// assistant ids, and for nothing else — assistants pruned by the
// STAGE7_ASSISTANTS build arg never see the tab, and never crash.

const originalEntityState = useEntityStore.getState();

const makeEntity = (id: string): Entity =>
  ({
    id,
    tenantId: 'tenant',
    name: `${id} assistant`,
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
  }) as Entity;

let fetchCalls: string[] = [];

const stubSteadyState = () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    fetchCalls.push(path);
    if (path === '/config.json') {
      return { ok: true, status: 200, json: async () => ({ auxBaseUrl: 'http://aux-runtime:5173' }) };
    }
    if (path === '/api/gateway/aux/health') {
      return { ok: true, status: 200, json: async () => ({ aux: { status: 'reachable' } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ skills: [], tools: [], missions: [], approvals: [] }) };
  }));
};

const renderWorkspace = (entity: Entity) => {
  useEntityStore.setState({
    entities: [entity],
    selectedEntity: entity,
    fetchEntity: vi.fn().mockResolvedValue(undefined),
    selectEntity: useEntityStore.getState().selectEntity,
  });
  return render(
    <MemoryRouter initialEntries={[`/entity/${entity.id}`]}>
      <Routes>
        <Route path="/entity/:id" element={<EntityWorkspace />} />
      </Routes>
    </MemoryRouter>,
  );
};

describe('EntityWorkspace AUX tab gating', () => {
  afterEach(() => {
    cleanup();
    useEntityStore.setState(originalEntityState, true);
    vi.unstubAllGlobals();
    resetAuxConfigCache();
    fetchCalls = [];
  });

  it.each(['career', 'songwriter'])('renders the AUX tab for %s', async (assistantId) => {
    stubSteadyState();
    renderWorkspace(makeEntity(assistantId));
    const tab = await screen.findByRole('button', { name: 'AUX' });
    expect(tab).toBeInTheDocument();

    tab.click();
    await waitFor(() => expect(screen.getByTestId('aux-panel')).toBeInTheDocument());
    // Embed URL: chrome-less embed mode via ?embed=1 with an engagement-rooted
    // deep link (OD-41 D5), resolved from runtime /config.json, not a build-time
    // bake (Haux embed contract, spec D6).
    await waitFor(() => expect(screen.getByTestId('aux-iframe')).toHaveAttribute('src', `http://aux-runtime:5173/?embed=1&engagement=eng-auto-artifact-${assistantId}`));
    // Pop-out opens the standalone URL — a full browser tab gets the app chrome.
    expect(screen.getByTestId('aux-popout')).toHaveAttribute('href', `http://aux-runtime:5173/?engagement=eng-auto-artifact-${assistantId}`);
    expect(screen.getByTestId('aux-popout')).toHaveAttribute('target', '_blank');
  });

  it.each(['asst-memory', 'asst-research'])('renders no AUX tab for %s', (assistantId) => {
    stubSteadyState();
    renderWorkspace(makeEntity(assistantId));
    expect(screen.queryByRole('button', { name: 'AUX' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('aux-panel')).not.toBeInTheDocument();
  });

  it('degrades to the offline placeholder when the probe fails — never a blank frame', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/config.json') {
        return { ok: true, status: 200, json: async () => ({ auxBaseUrl: 'http://aux-runtime:5173' }) };
      }
      if (path === '/api/gateway/aux/health') {
        return { ok: true, status: 200, json: async () => ({ aux: { status: 'unreachable' } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ skills: [], tools: [], missions: [], approvals: [] }) };
    }));
    renderWorkspace(makeEntity('career'));

    const tab = await screen.findByRole('button', { name: 'AUX' });
    tab.click();
    const degraded = await screen.findByTestId('aux-degraded');
    expect(degraded).toHaveTextContent('AUX is unavailable — Situation offline.');
    expect(degraded).toHaveTextContent('Retry');
    expect(screen.queryByTestId('aux-iframe')).not.toBeInTheDocument();
  });

  it('recovers to the iframe when a retry probe succeeds', async () => {
    const { userEvent } = await import('@testing-library/user-event');
    let auxReachable = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/config.json') {
        return { ok: true, status: 200, json: async () => ({ auxBaseUrl: 'http://aux-runtime:5173' }) };
      }
      if (path === '/api/gateway/aux/health') {
        return { ok: true, status: 200, json: async () => ({ aux: { status: auxReachable ? 'reachable' : 'unreachable' } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ skills: [], tools: [], missions: [], approvals: [] }) };
    }));
    renderWorkspace(makeEntity('career'));

    const tab = await screen.findByRole('button', { name: 'AUX' });
    tab.click();
    await screen.findByTestId('aux-degraded');

    auxReachable = true;
    await userEvent.click(screen.getByTestId('aux-retry'));
    await waitFor(() => expect(screen.getByTestId('aux-iframe')).toHaveAttribute('src', 'http://aux-runtime:5173/?embed=1&engagement=eng-auto-artifact-career'));
    expect(screen.queryByTestId('aux-degraded')).not.toBeInTheDocument();
  });
});
