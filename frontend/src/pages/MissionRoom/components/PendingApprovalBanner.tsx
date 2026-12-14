import type { Dispatch, SetStateAction } from 'react';
import type { FeedEvent } from '../../../stores/feedStore';
import type { MissionDetail } from '../../../stores/missionsStore';
import MissionArtifactContent from '../../../components/MissionArtifactContent';
import { getArtifactPurpose } from '../../../types/missionArtifact';
import {
  missionAgentRoleLabel,
  userFacingTaskTitle,
} from '../../../utils/missionEvents';
import {
  getTaskStatus,
  type MissionArtifactItem,
  type PendingApprovalInfo,
  type PendingPhaseApprovalState,
  type PhaseOutput,
  type Plan,
  type PlanPhase,
  type Tab,
} from '../utils/missionRoomHelpers';

export interface PendingApprovalBannerProps {
  pendingApproval: PendingApprovalInfo;
  pendingPhase: PlanPhase | undefined;
  pendingPhaseApprovalState: PendingPhaseApprovalState;
  plan: Plan | null;
  phaseOutputs: PhaseOutput[];
  missionEvents: FeedEvent[];
  artifactItems: MissionArtifactItem[];
  detail: MissionDetail | undefined;
  approvalActionError: string | null;
  handleApprove: () => Promise<void>;
  handleReject: () => Promise<void>;
  setTab: Dispatch<SetStateAction<Tab>>;
}

export function PendingApprovalBanner({
  pendingApproval,
  pendingPhase,
  pendingPhaseApprovalState,
  plan,
  phaseOutputs,
  missionEvents,
  artifactItems,
  detail,
  approvalActionError,
  handleApprove,
  handleReject,
  setTab,
}: PendingApprovalBannerProps) {
  return (
        <div
          className="error-banner"
          style={{ background: 'rgba(245,158,11,0.15)' }}
        >
          <div>
            <strong style={{ color: '#ea5809' }}>Action required:</strong>{' '}
            {pendingApproval.question}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button onClick={handleApprove} disabled={!pendingPhaseApprovalState.ready}>
              Approve phase
            </button>
            <button className="danger" onClick={handleReject}>Reject phase</button>
            <button className="secondary" onClick={() => setTab('plan')}>Open full plan</button>
          </div>
          {!pendingPhaseApprovalState.ready && (
            <div className="muted" style={{ marginTop: 6, fontSize: '12px' }}>
              {pendingPhaseApprovalState.incompleteTasks > 0
                ? `${pendingPhaseApprovalState.incompleteTasks} task(s) are not yet recorded as complete. `
                : ''}
              {pendingPhaseApprovalState.missingArtifacts > 0
                ? `${pendingPhaseApprovalState.missingArtifacts} task(s) still have expected deliverables that have not been published.`
                : ''}
              {!pendingPhase && 'The phase plan is not available yet.'}
            </div>
          )}
          {approvalActionError && <span className="muted">{approvalActionError}</span>}
          {pendingPhase && (
            <details open style={{ marginTop: 8 }}>
              <summary style={{ cursor: 'pointer', color: '#38bdf8', fontSize: '13px' }}>
                Review plan and phase deliverables
              </summary>
              {plan?.summary && (
                <p className="muted" style={{ marginTop: 6, fontSize: '13px' }}>{plan.summary}</p>
              )}
              <div style={{ marginTop: 6, fontSize: '13px' }}>
                <strong>{pendingPhase.name}</strong>
                {pendingPhase.goal && <span className="muted"> — {pendingPhase.goal}</span>}
                {pendingPhase.requiresApproval && <span className="badge">requires approval</span>}
              </div>
              <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0', fontSize: '13px' }}>
                {pendingPhase.tasks.map((task) => {
                  const taskStatus = getTaskStatus(task, pendingPhase.id, phaseOutputs, missionEvents, detail?.status);
                  const expected = task.expectedArtifacts || [];
                  const produced = artifactItems.filter((artifact) =>
                    artifact.kind === 'produced'
                    && artifact.phaseId === pendingPhase.id
                    && artifact.taskId === task.id
                  );
                  return (
                    <li key={task.id} style={{ padding: '8px 0', borderTop: '1px solid rgba(148,163,184,0.2)' }}>
                      <div>
                        <strong>{userFacingTaskTitle(task.title, task.id)}</strong>
                        {task.agentRole && <span className="badge">🤖 {missionAgentRoleLabel(task.agentRole)}</span>}
                        {taskStatus && <span className={`badge ${taskStatus}`}>{taskStatus}</span>}
                      </div>
                      {task.description && <p className="muted" style={{ margin: '4px 0' }}>{task.description}</p>}
                      {expected.length > 0 && (
                        <div className="muted" style={{ fontSize: '12px', marginTop: 4 }}>
                          Expected deliverables: {expected.join(', ')}
                        </div>
                      )}
                      {produced.length > 0 ? (
                        <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0' }}>
                          {produced.map((artifact) => (
                            <li key={artifact.id} style={{ marginBottom: 6, padding: 6, background: 'rgba(255,255,255,0.03)', borderRadius: 4 }}>
                              <strong style={{ color: '#38bdf8', fontSize: '12px' }}>{artifact.name}</strong>
                              <span className={`badge ${getArtifactPurpose(artifact)}`}>
                                {getArtifactPurpose(artifact) === 'execution-outcome'
                                  ? 'Execution outcome'
                                  : getArtifactPurpose(artifact)}
                              </span>
                              {(artifact.content !== undefined || artifact.data !== undefined || artifact.url) && (
                                <details style={{ marginTop: 4 }}>
                                  <summary style={{ cursor: 'pointer', fontSize: '11px', color: '#94a3b8' }}>View artifact</summary>
                                  <MissionArtifactContent artifact={artifact} />
                                </details>
                              )}
                              {artifact.url && <a href={artifact.url} target="_blank" rel="noreferrer">Open artifact</a>}
                            </li>
                          ))}
                        </ul>
                      ) : expected.length > 0 ? (
                        <div className="muted" style={{ color: '#f59e0b', fontSize: '12px', marginTop: 4 }}>
                          No produced artifact is recorded for this task yet.
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
        </div>
  );
}

export default PendingApprovalBanner;
