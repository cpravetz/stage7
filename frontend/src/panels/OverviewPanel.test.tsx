import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OverviewPanel } from './OverviewPanel';
import { MemoryPanel } from './MemoryPanel';
import { deriveMemoryEntries } from '../lib/memoryEntries';
import SpendLimitNotice from '../components/SpendLimitNotice';
import { useSpendLimitStore } from '../stores/spendLimitStore';
import { useAssistantViewStore } from '../stores/assistantViewStore';
import type { Entity } from '../stores/entityStore';
import type { ToolBinding } from '../types/workspace';

const contractBody = {
  error: 'SPEND_LIMIT_REACHED',
  userId: 'usr_123',
  period: 'month',
  limit: 25,
  spent: 25.03,
  periodEnd: '2026-12-01T00:00:00.000Z',
};

let entityCounter = 0;

function makeEntity(): Entity {
  entityCounter += 1;
  return {
    id: `asst-${entityCounter}`,
    tenantId: 'tenant',
    name: 'Assistant',
    description: '',
    type: 'assistant',
    status: 'ready',
    systemPrompt: '',
    tools: [],
    metadata: {},
    createdAt: '2026-01-01T00:00:00.000Z',
  } as unknown as Entity;
}

const userTool = {
  name: 'echo',
  enabled: true,
} as unknown as ToolBinding;

const userSkill = {
  id: 'echo',
  key: 'echo',
  name: 'Echo',
  description: 'echoes',
  triggers: [{ kind: 'user' }],
};

function renderPanel(entity: Entity) {
  return render(
    <MemoryRouter>
      <OverviewPanel
        entity={entity}
        toolBindings={[userTool]}
        availableSkills={[userSkill]}
        knowledgeEntries={[]}
        transactionGuidanceEntries={[]}
        memoryContext={{}}
        missionInput=""
        setMissionInput={vi.fn()}
        recurrence={null}
        setRecurrence={vi.fn()}
        recurringMissions={[]}
        stopRecurringMission={vi.fn()}
        running={false}
        runMission={vi.fn()}
      />
      {/* The notice renders globally from Layout; mounted here to prove the
          tool-run refusal reaches the visible alert. */}
      <SpendLimitNotice />
    </MemoryRouter>,
  );
}

function mockFetch(status: number, body: string) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
}

describe('OverviewPanel tool-run spend refusals', () => {
  afterEach(() => {
    cleanup();
    useSpendLimitStore.setState({ refusal: null });
    vi.unstubAllGlobals();
  });

  it('a refused run (429 contract body) sets the notice store and renders the alert', async () => {
    const entity = makeEntity();
    mockFetch(429, JSON.stringify(contractBody));
    renderPanel(entity);

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() => {
      expect(useSpendLimitStore.getState().refusal).toEqual({
        error: 'SPEND_LIMIT_REACHED',
        period: 'month',
        limit: 25,
        spent: 25.03,
        periodEnd: '2026-12-01T00:00:00.000Z',
      });
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Model activity is paused');
    await waitFor(() => {
      expect(useAssistantViewStore.getState().assistantViews[entity.id]?.runResults.echo)
        .toBe(JSON.stringify(contractBody));
    });
  });

  it('a 429 with a malformed body does not set the notice', async () => {
    const entity = makeEntity();
    mockFetch(429, 'gateway exploded');
    renderPanel(entity);

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() => {
      expect(useAssistantViewStore.getState().assistantViews[entity.id]?.runResults.echo)
        .toBe('gateway exploded');
    });
    expect(useSpendLimitStore.getState().refusal).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('non-429 statuses behave as before: result text shown, no notice', async () => {
    const entity = makeEntity();
    mockFetch(400, JSON.stringify({ error: 'BAD_REQUEST' }));
    renderPanel(entity);

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() => {
      expect(useAssistantViewStore.getState().assistantViews[entity.id]?.runResults.echo)
        .toBe(JSON.stringify({ error: 'BAD_REQUEST' }));
    });
    expect(useSpendLimitStore.getState().refusal).toBeNull();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('OverviewPanel user-triggered skill configuration gate', () => {
  afterEach(() => {
    cleanup();
    useAssistantViewStore.setState({ assistantViews: {} });
    vi.unstubAllGlobals();
  });

  function renderWithSkill(skill: Record<string, unknown>, tool: ToolBinding, entity: Entity) {
    return render(
      <MemoryRouter>
        <OverviewPanel
          entity={entity}
          toolBindings={[tool]}
          availableSkills={[skill as never]}
          knowledgeEntries={[]}
          transactionGuidanceEntries={[]}
          memoryContext={{}}
          missionInput=""
          setMissionInput={vi.fn()}
          recurrence={null}
          setRecurrence={vi.fn()}
          recurringMissions={[]}
          stopRecurringMission={vi.fn()}
          running={false}
          runMission={vi.fn()}
        />
      </MemoryRouter>,
    );
  }

  it('replaces Run with "Please configure" when a required config value is missing', () => {
    const entity = makeEntity();
    const tool = { name: 'gated', enabled: true } as unknown as ToolBinding;
    const skill = {
      id: 'gated',
      key: 'gated',
      name: 'Gated',
      description: 'needs config',
      triggers: [{ kind: 'user' }],
      configSchema: { type: 'object', properties: { apiKey: { type: 'string' } }, required: ['apiKey'] },
    };
    renderWithSkill(skill, tool, entity);

    expect(screen.queryByRole('button', { name: 'Run' })).not.toBeInTheDocument();
    const configure = screen.getByRole('button', { name: 'Please configure' });
    fireEvent.click(configure);

    const view = useAssistantViewStore.getState().assistantViews[entity.id];
    expect(view?.activeTab).toBe('tool-settings');
    expect(view?.pendingConfigSkill).toBe('gated');
  });

  it('shows Run (not "Please configure") when required config is already provided', () => {
    const entity = makeEntity();
    const tool = {
      name: 'gated',
      enabled: true,
      config: { apiKey: 'sk-123' },
    } as unknown as ToolBinding;
    const skill = {
      id: 'gated',
      key: 'gated',
      name: 'Gated',
      description: 'needs config',
      triggers: [{ kind: 'user' }],
      configSchema: { type: 'object', properties: { apiKey: { type: 'string' } }, required: ['apiKey'] },
    };
    renderWithSkill(skill, tool, entity);

    expect(screen.getByRole('button', { name: 'Run' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Please configure' })).not.toBeInTheDocument();
  });

  it('gates a skill whose schema has no required fields but nothing is configured yet', () => {
    const entity = makeEntity();
    const tool = { name: 'gated', enabled: true } as unknown as ToolBinding;
    const skill = {
      id: 'gated',
      key: 'gated',
      name: 'Gated',
      description: 'optional settings only',
      triggers: [{ kind: 'user' }],
      configSchema: { type: 'object', properties: { endpointUrl: { type: 'string' } } },
    };
    renderWithSkill(skill, tool, entity);

    expect(screen.getByRole('button', { name: 'Please configure' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run' })).not.toBeInTheDocument();
  });
});

describe('OverviewPanel automatic-run visibility (OD-27 D2)', () => {
  const autoTool = { name: 'career-job-market-positioning-evaluator', enabled: true } as unknown as ToolBinding;
  const autoSkill = {
    id: 'career-job-market-positioning-evaluator',
    key: 'career-job-market-positioning-evaluator',
    name: 'Market Positioning Advisor',
    description: 'advises',
    triggers: [{ kind: 'event', eventId: 'career.resume.uploaded' }],
  };

  function renderAuto(entity: Entity) {
    return render(
      <MemoryRouter>
        <OverviewPanel
          entity={entity}
          toolBindings={[autoTool]}
          availableSkills={[autoSkill as never]}
          knowledgeEntries={[]}
          transactionGuidanceEntries={[]}
          memoryContext={{}}
          missionInput=""
          setMissionInput={vi.fn()}
          recurrence={null}
          setRecurrence={vi.fn()}
          recurringMissions={[]}
          stopRecurringMission={vi.fn()}
          running={false}
          runMission={vi.fn()}
        />
      </MemoryRouter>,
    );
  }

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders the latest successful run\'s output in place of the hint', async () => {
    const entity = makeEntity();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/skill-store/internal/')) {
        // Real route shape: { success, ...storeRecord } where the skill-store
        // record's own data field holds { skillId, runs } (observed live).
        return new Response(JSON.stringify({
          success: true,
          data: {
            key: 'event-stage/career-job-market-positioning-evaluator',
            data: {
              skillId: 'career-job-market-positioning-evaluator',
              runs: [
                {
                  id: 'run-1',
                  outcome: 'success',
                  result: { success: true, summary: 'Positioning: enterprise reliability.' },
                  recordedAt: '2026-12-05T10:00:00.000Z',
                },
              ],
            },
          },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    renderAuto(entity);

    await waitFor(() => {
      expect(screen.getByText(/Positioning: enterprise reliability/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/has not been used yet/)).not.toBeInTheDocument();
  });

  it('renders a failed run as a visible failure with its error text — never as success', async () => {
    const entity = makeEntity();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/skill-store/internal/')) {
        return new Response(JSON.stringify({
          success: true,
          data: {
            data: {
              runs: [{ id: 'run-2', outcome: 'failed', error: 'career-profile-intake returned blocked: no readable profile' }],
            },
          },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    renderAuto(entity);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Automatic run failed');
    expect(alert).toHaveTextContent('career-profile-intake returned blocked: no readable profile');
    expect(screen.queryByText(/has not been used yet/)).not.toBeInTheDocument();
  });

  it('keeps the static hint when no staged run exists (200 null record)', async () => {
    const entity = makeEntity();
    // New skill-store shape: 200 with `{ record: null }` for a key never written.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, record: null }), { status: 200 })));
    renderAuto(entity);

    expect(await screen.findByText(/has not been used yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the static hint when the skill-store 404s (legacy/defensive)', async () => {
    const entity = makeEntity();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'Key not found' }), { status: 404 })));
    renderAuto(entity);

    expect(await screen.findByText(/has not been used yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('degrades gracefully when the event-stage fetch throws', async () => {
    const entity = makeEntity();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    renderAuto(entity);

    expect(await screen.findByText(/has not been used yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('Overview and Memory panel agreement', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function renderBoth(memoryContext: Record<string, unknown>) {
    const entity = makeEntity();
    return render(
      <MemoryRouter>
        <OverviewPanel
          entity={entity}
          toolBindings={[]}
          availableSkills={[]}
          knowledgeEntries={[]}
          transactionGuidanceEntries={[]}
          memoryContext={memoryContext}
          missionInput=""
          setMissionInput={vi.fn()}
          recurrence={null}
          setRecurrence={vi.fn()}
          recurringMissions={[]}
          stopRecurringMission={vi.fn()}
          running={false}
          runMission={vi.fn()}
        />
        <MemoryPanel memoryContext={memoryContext} setMemoryContext={vi.fn()} />
      </MemoryRouter>,
    );
  }

  const countFromOverview = (container: HTMLElement): number => {
    const block = Array.from(container.querySelectorAll('.meta-grid > div'))
      .find((el) => el.textContent?.startsWith('Memory Entries:'));
    return Number(block?.textContent?.replace('Memory Entries:', '').trim());
  };

  it('freshly loaded: Overview count equals the Memory panel entry rows', () => {
    const { container } = renderBoth({
      context: { favoriteColor: 'teal', homeCity: 'Lisbon', lastInteraction: '2026-12-01T00:00:00.000Z' },
      notes: 'Prefers short answers.',
    });
    expect(countFromOverview(container)).toBe(3);
    // notes row is present but not an entry row
    expect(screen.getByText('notes')).toBeInTheDocument();
    expect(container.querySelectorAll('.input-row')).toHaveLength(4);
  });

  it('after Clear Memory: count drops to 0 in both views', () => {
    const setMemoryContext = vi.fn();
    const entity = makeEntity();
    const loaded = { context: { favoriteColor: 'teal' }, notes: '' };
    const { container } = render(
      <MemoryRouter>
        <OverviewPanel
          entity={entity}
          toolBindings={[]}
          availableSkills={[]}
          knowledgeEntries={[]}
          transactionGuidanceEntries={[]}
          memoryContext={loaded}
          missionInput=""
          setMissionInput={vi.fn()}
          recurrence={null}
          setRecurrence={vi.fn()}
          recurringMissions={[]}
          stopRecurringMission={vi.fn()}
          running={false}
          runMission={vi.fn()}
        />
        <MemoryPanel memoryContext={loaded} setMemoryContext={setMemoryContext} />
      </MemoryRouter>,
    );
    expect(countFromOverview(container)).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Memory' }));
    const cleared = setMemoryContext.mock.calls[0][0] as Record<string, unknown>;
    expect(deriveMemoryEntries(cleared).entries).toHaveLength(0);
  });

  it('after Update: the new timestamp is a context entry both views count', () => {
    const setMemoryContext = vi.fn();
    const entity = makeEntity();
    const loaded = { context: { favoriteColor: 'teal' }, notes: '' };
    const { container } = render(
      <MemoryRouter>
        <OverviewPanel
          entity={entity}
          toolBindings={[]}
          availableSkills={[]}
          knowledgeEntries={[]}
          transactionGuidanceEntries={[]}
          memoryContext={loaded}
          missionInput=""
          setMissionInput={vi.fn()}
          recurrence={null}
          setRecurrence={vi.fn()}
          recurringMissions={[]}
          stopRecurringMission={vi.fn()}
          running={false}
          runMission={vi.fn()}
        />
        <MemoryPanel memoryContext={loaded} setMemoryContext={setMemoryContext} />
      </MemoryRouter>,
    );
    expect(countFromOverview(container)).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Update Timestamp' }));
    const updated = setMemoryContext.mock.calls[0][0] as Record<string, unknown>;
    // The updated blob re-derived through the shared helper: 2 entries, notes separate.
    expect(deriveMemoryEntries(updated).entries.map((e) => e.key).sort())
      .toEqual(['favoriteColor', 'lastInteraction']);
  });
});

describe('OverviewPanel event-stage negative cache (OD-52 D3)', () => {
  const autoTool = { name: 'career-job-market-positioning-evaluator', enabled: true } as unknown as ToolBinding;
  const autoSkill = {
    id: 'career-job-market-positioning-evaluator',
    key: 'career-job-market-positioning-evaluator',
    name: 'Market Positioning Advisor',
    description: 'advises',
    triggers: [{ kind: 'event', eventId: 'career.resume.uploaded' }],
  };

  function renderAuto(entity: Entity) {
    return render(
      <MemoryRouter>
        <OverviewPanel
          entity={entity}
          toolBindings={[autoTool]}
          availableSkills={[autoSkill as never]}
          knowledgeEntries={[]}
          transactionGuidanceEntries={[]}
          memoryContext={{}}
          missionInput=""
          setMissionInput={vi.fn()}
          recurrence={null}
          setRecurrence={vi.fn()}
          recurringMissions={[]}
          stopRecurringMission={vi.fn()}
          running={false}
          runMission={vi.fn()}
        />
      </MemoryRouter>,
    );
  }

  const notFoundFetch = () =>
    vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'Key not found' }), { status: 404 }));

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('a second lookup for a 404-ed skillId within one mount issues no additional fetch', async () => {
    const entity = makeEntity();
    const fetchMock = notFoundFetch();
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = renderAuto(entity);

    expect(await screen.findByText(/has not been used yet/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Re-run the fetch effect within the same mount (new toolBindings identity
    // gives automaticSkillIds a new value, which re-runs the effect). The
    // negative cache answers the repeat lookup without a network call.
    rerender(
      <MemoryRouter>
        <OverviewPanel
          entity={entity}
          toolBindings={[{ ...autoTool }]}
          availableSkills={[autoSkill as never]}
          knowledgeEntries={[]}
          transactionGuidanceEntries={[]}
          memoryContext={{}}
          missionInput=""
          setMissionInput={vi.fn()}
          recurrence={null}
          setRecurrence={vi.fn()}
          recurringMissions={[]}
          stopRecurringMission={vi.fn()}
          running={false}
          runMission={vi.fn()}
        />
      </MemoryRouter>,
    );
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/has not been used yet/)).toBeInTheDocument();
  });

  it('panel remount refetches a 404-ed skillId (cache cleared)', async () => {
    const entity = makeEntity();
    const fetchMock = notFoundFetch();
    vi.stubGlobal('fetch', fetchMock);
    const firstMount = renderAuto(entity);

    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);

    firstMount.unmount();
    renderAuto(entity);

    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(/has not been used yet/)).toBeInTheDocument();
  });
});
