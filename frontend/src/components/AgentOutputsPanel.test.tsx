import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useFeedStore, type FeedEvent } from '../stores/feedStore';
import AgentOutputsPanel from './AgentOutputsPanel';
import { canonicalGraphRole, operatorNodeId } from '../utils/agentGraph';

vi.mock('../utils/api', () => ({
  fetchJSON: vi.fn().mockResolvedValue({ agents: [] }),
}));

const MISSION = 'm-1';

function event(id: string, type: string, timestamp: number, metadata: Record<string, unknown> = {}): FeedEvent {
  return { id, type, source: 'orchestrator', message: type, timestamp, missionId: MISSION, metadata };
}

function renderPanel(plan?: unknown, missionStatus?: string) {
  return render(
    <MemoryRouter>
      <AgentOutputsPanel missionId={MISSION} missionStatus={missionStatus} plan={plan as never} />
    </MemoryRouter>,
  );
}

describe('AgentOutputsPanel graph view', () => {
  afterEach(() => {
    useFeedStore.setState({ events: [] });
  });

  it('shows the existing empty-state line when no agents are recorded', async () => {
    useFeedStore.setState({ events: [] });
    renderPanel();
    // The mount-time enrichment fetch resolves into an empty agent set.
    expect(await screen.findByText('No agents recorded for this mission.')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Agent network graph' })).not.toBeInTheDocument();
  });

  it('renders a single agent with no edges', async () => {
    useFeedStore.setState({
      events: [event('t1', 'task_started', 1, { agentRole: 'researcher' })],
    });
    renderPanel();
    // Wait for the mount-time enrichment fetch to settle.
    await screen.findByText('Researcher Agent');
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    const svg = screen.getByRole('img', { name: 'Agent network graph' });
    expect(svg).toBeInTheDocument();
    // One agent node, no edges: without a running mission the director is not
    // synthesized, so the director→agent task edge points at a missing node
    // and is dropped rather than drawn.
    expect(svg.querySelectorAll('g[data-node-id]')).toHaveLength(1);
    expect(svg.querySelectorAll('line')).toHaveLength(0);
  });

  it('renders multi-agent graphs with solid task edges and dashed plan-dependency edges', () => {
    useFeedStore.setState({
      events: [
        event('t1', 'task_started', 1, { agentRole: 'researcher' }),
        event('t2', 'task_completed', 2, { agentRole: 'researcher' }),
        event('t3', 'task_started', 3, { agentRole: 'writer' }),
      ],
    });
    const plan = {
      phases: [{
        id: 'phase-1',
        tasks: [
          { id: 'task-1', title: 'Draft', agentRole: 'researcher' },
          { id: 'task-2', title: 'Write', agentRole: 'writer', dependsOnTaskIds: ['task-1'] },
        ],
      }],
    };
    renderPanel(plan, 'running');
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));

    const svg = screen.getByRole('img', { name: 'Agent network graph' });
    // Director + researcher + writer, derived from events and the plan.
    const nodeIds = Array.from(svg.querySelectorAll('g[data-node-id]')).map((n) => n.getAttribute('data-node-id'));
    expect(nodeIds).toContain(`agent-${MISSION}-${canonicalGraphRole('mission-director')}`);
    expect(nodeIds).toContain(`agent-${MISSION}-researcher`);
    expect(nodeIds).toContain(`agent-${MISSION}-writer`);
    // 3 nodes -> 2 task edges + 1 dashed dependency edge
    expect(svg.querySelectorAll('line')).toHaveLength(3);
    expect(svg.querySelector('line[stroke-dasharray]')).not.toBeNull();
    expect(screen.getByLabelText('Graph legend')).toHaveTextContent('Observed (feed)');
    expect(screen.getByLabelText('Graph legend')).toHaveTextContent('Planned artifact flow');
  });

  it('opens the detail strip on node click and moves selection on a second node', () => {
    useFeedStore.setState({
      events: [
        event('t1', 'task_started', 1, { agentRole: 'researcher' }),
        event('t2', 'task_completed', 2, { agentRole: 'writer' }),
      ],
    });
    renderPanel(undefined, 'running');
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));

    const directorNode = screen.getByRole('img', { name: 'Agent network graph' })
      .querySelector(`g[data-node-id="agent-${MISSION}-${canonicalGraphRole('mission-director')}"]`);
    expect(directorNode).not.toBeNull();
    fireEvent.click(directorNode!);

    const strip = screen.getByTestId('agent-detail-strip');
    expect(strip).toHaveTextContent('Director');
    expect(strip).toHaveTextContent('running');

    const writerNode = screen.getByRole('img', { name: 'Agent network graph' })
      .querySelector(`g[data-node-id="agent-${MISSION}-writer"]`);
    fireEvent.click(writerNode!);
    expect(screen.getByTestId('agent-detail-strip')).toHaveTextContent('Writer');
  });

  it('clicking a selected node again clears the detail strip', () => {
    useFeedStore.setState({
      events: [event('t1', 'task_started', 1, { agentRole: 'researcher' })],
    });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    const researcherNode = screen.getByRole('img', { name: 'Agent network graph' })
      .querySelector(`g[data-node-id="agent-${MISSION}-researcher"]`);
    fireEvent.click(researcherNode!);
    expect(screen.getByTestId('agent-detail-strip')).toBeInTheDocument();
    fireEvent.click(researcherNode!);
    expect(screen.queryByTestId('agent-detail-strip')).not.toBeInTheDocument();
  });

  it('never renders raw metadata.output in the graph or detail strip', () => {
    useFeedStore.setState({
      events: [
        event('t1', 'task_started', 1, { agentRole: 'researcher' }),
        event('t2', 'task_completed', 2, { agentRole: 'researcher', output: '[secret:api-key] classified payload' }),
      ],
    });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    const researcherNode = screen.getByRole('img', { name: 'Agent network graph' })
      .querySelector(`g[data-node-id="agent-${MISSION}-researcher"]`);
    fireEvent.click(researcherNode!);
    const strip = screen.getByTestId('agent-detail-strip');
    expect(strip).not.toHaveTextContent('[secret:api-key]');
    expect(strip).not.toHaveTextContent('classified payload');
  });

  it('does not add an operator node without observed conversation', () => {
    useFeedStore.setState({
      events: [event('t1', 'task_started', 1, { agentRole: 'researcher' })],
    });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    const nodeIds = Array.from(
      screen.getByRole('img', { name: 'Agent network graph' }).querySelectorAll('g[data-node-id]'),
    ).map((n) => n.getAttribute('data-node-id'));
    expect(nodeIds).not.toContain(operatorNodeId(MISSION));
  });
});
