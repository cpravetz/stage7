import '@testing-library/jest-dom';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEntityStore, type Entity } from '../stores/entityStore';
import EntityWorkspace from './EntityWorkspace';
import { resetSurfacesConfigCache } from '../utils/surfacesConfig';
import type { AssistantSurface } from '@stage7/shared';

// OD-46 Part 2: surface tabs mount from the assistant's declarative `surfaces`
// configuration — for any assistant, with no assistant-id conditionals in
// code. An assistant with no surfaces block renders no surface tab and never
// crashes; a third assistant gains the tab with configuration only.

const originalEntityState = useEntityStore.getState();

/** The review surface block, exactly as an assistant.json declares it. */
const reviewSurface = (baseUrl: string): Record<string, AssistantSurface> => ({
  review: {
    type: 'external-embed',
    title: 'Review',
    baseUrlEnv: 'HAUX_REVIEW_BASE_URL',
    embed: { params: { embed: '1' } },
    deepLink: { param: 'engagement', value: 'eng-auto-ingress-{connectionId}' },
    popout: true,
    probe: { path: '/api/gateway/surfaces/review/health' },
    connection: 'haux',
  },
});

const makeEntity = (id: string, surfaces?: Record<string, AssistantSurface>): Entity =>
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
    ...(surfaces ? { surfaces } : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }) as Entity;

let fetchCalls: string[] = [];

const stubSteadyState = () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    fetchCalls.push(path);
    if (path === '/config.json') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          surfaces: { HAUX_REVIEW_BASE_URL: { baseUrl: 'http://surface-runtime:5173' } },
          connections: { haux: { connectionId: 'conn_01HTESTCONNECTIONID0000' } },
        }),
      };
    }
    if (path === '/api/gateway/surfaces/review/health') {
      return { ok: true, status: 200, json: async () => ({ surface: { status: 'reachable', detail: null } }) };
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

describe('EntityWorkspace declarative surface tabs', () => {
  afterEach(() => {
    cleanup();
    useEntityStore.setState(originalEntityState, true);
    vi.unstubAllGlobals();
    resetSurfacesConfigCache();
    fetchCalls = [];
  });

  it.each(['career', 'songwriter'])('renders the review surface tab for %s from configuration', async (assistantId) => {
    stubSteadyState();
    renderWorkspace(makeEntity(assistantId, reviewSurface('http://surface-runtime:5173')));
    const tab = await screen.findByRole('button', { name: 'Review' });
    expect(tab).toBeInTheDocument();

    tab.click();
    await waitFor(() => expect(screen.getByTestId('surface-panel-review')).toBeInTheDocument());
    // Embed URL: chrome-less embed mode via ?embed=1 with a connection-rooted
    // deep link (v0.12 hook ingress), {connectionId} resolved from the
    // deployment's connection binding at render.
    await waitFor(() => expect(screen.getByTestId('surface-iframe-review')).toHaveAttribute(
      'src',
      'http://surface-runtime:5173/?embed=1&engagement=eng-auto-ingress-conn_01HTESTCONNECTIONID0000',
    ));
    // Pop-out opens the standalone URL — a full browser tab gets the app chrome.
    expect(screen.getByTestId('surface-popout-review')).toHaveAttribute(
      'href',
      'http://surface-runtime:5173/?engagement=eng-auto-ingress-conn_01HTESTCONNECTIONID0000',
    );
    expect(screen.getByTestId('surface-popout-review')).toHaveAttribute('target', '_blank');
  });

  it('mounts a surface on a third assistant with configuration only — no code change', async () => {
    // The config-only claim (OD-46 criterion 2): an assistant id that appears
    // nowhere in code renders the same tab from its surfaces block alone.
    stubSteadyState();
    renderWorkspace(makeEntity('contract-reviewer', reviewSurface('http://surface-runtime:5173')));
    const tab = await screen.findByRole('button', { name: 'Review' });
    expect(tab).toBeInTheDocument();

    tab.click();
    await waitFor(() => expect(screen.getByTestId('surface-iframe-review')).toHaveAttribute(
      'src',
      'http://surface-runtime:5173/?embed=1&engagement=eng-auto-ingress-conn_01HTESTCONNECTIONID0000',
    ));
  });

  it.each(['asst-memory', 'asst-research'])('renders no surface tab for %s without a surfaces block', (assistantId) => {
    stubSteadyState();
    renderWorkspace(makeEntity(assistantId));
    expect(screen.queryByRole('button', { name: 'Review' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('surface-panel-review')).not.toBeInTheDocument();
  });

  it('degrades to the offline placeholder when the probe fails — never a blank frame', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/config.json') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            surfaces: { HAUX_REVIEW_BASE_URL: { baseUrl: 'http://surface-runtime:5173' } },
            connections: { haux: { connectionId: 'conn_01HTESTCONNECTIONID0000' } },
          }),
        };
      }
      if (path === '/api/gateway/surfaces/review/health') {
        return { ok: true, status: 200, json: async () => ({ surface: { status: 'unreachable', detail: 'probe target responded 502' } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ skills: [], tools: [], missions: [], approvals: [] }) };
    }));
    renderWorkspace(makeEntity('career', reviewSurface('http://surface-runtime:5173')));

    const tab = await screen.findByRole('button', { name: 'Review' });
    tab.click();
    const degraded = await screen.findByTestId('surface-degraded-review');
    expect(degraded).toHaveTextContent('Review is unavailable — external surface offline.');
    expect(degraded).toHaveTextContent('Retry');
    expect(screen.queryByTestId('surface-iframe-review')).not.toBeInTheDocument();
  });

  it('degrades with an explanatory placeholder when the connection binding is unresolvable', async () => {
    // An unresolvable {connectionId} must degrade honestly — not deep-link an
    // engagement the embed host would silently ignore (the v0.12 failure this
    // contract replaces).
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/config.json') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            surfaces: { HAUX_REVIEW_BASE_URL: { baseUrl: 'http://surface-runtime:5173' } },
            connections: {},
          }),
        };
      }
      if (path === '/api/gateway/surfaces/review/health') {
        return { ok: true, status: 200, json: async () => ({ surface: { status: 'reachable', detail: null } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ skills: [], tools: [], missions: [], approvals: [] }) };
    }));
    renderWorkspace(makeEntity('career', reviewSurface('http://surface-runtime:5173')));

    const tab = await screen.findByRole('button', { name: 'Review' });
    tab.click();
    const degraded = await screen.findByTestId('surface-degraded-review');
    expect(degraded).toHaveTextContent('connection binding "haux" is not configured');
    expect(screen.queryByTestId('surface-iframe-review')).not.toBeInTheDocument();
  });

  it('recovers to the iframe when a retry probe succeeds', async () => {
    const { userEvent } = await import('@testing-library/user-event');
    let surfaceReachable = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/config.json') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            surfaces: { HAUX_REVIEW_BASE_URL: { baseUrl: 'http://surface-runtime:5173' } },
            connections: { haux: { connectionId: 'conn_01HTESTCONNECTIONID0000' } },
          }),
        };
      }
      if (path === '/api/gateway/surfaces/review/health') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ surface: { status: surfaceReachable ? 'reachable' : 'unreachable', detail: null } }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ skills: [], tools: [], missions: [], approvals: [] }) };
    }));
    renderWorkspace(makeEntity('career', reviewSurface('http://surface-runtime:5173')));

    const tab = await screen.findByRole('button', { name: 'Review' });
    tab.click();
    await screen.findByTestId('surface-degraded-review');

    surfaceReachable = true;
    await userEvent.click(screen.getByTestId('surface-retry-review'));
    await waitFor(() => expect(screen.getByTestId('surface-iframe-review')).toHaveAttribute(
      'src',
      'http://surface-runtime:5173/?embed=1&engagement=eng-auto-ingress-conn_01HTESTCONNECTIONID0000',
    ));
    expect(screen.queryByTestId('surface-degraded-review')).not.toBeInTheDocument();
  });
});
