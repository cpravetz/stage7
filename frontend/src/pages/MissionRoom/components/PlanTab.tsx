import type { FeedEvent } from '../../../stores/feedStore';
import type { MissionDetail } from '../../../stores/missionsStore';
import {
  missionAgentRoleLabel,
  userFacingTaskTitle,
  type ModelUsageSummary,
} from '../../../utils/missionEvents';
import {
  derivePhaseStatus,
  getTaskStatus,
  type MissionArtifactItem,
  type PhaseOutput,
  type Plan,
} from '../utils/missionRoomHelpers';
import { MissionDuration } from './MissionDuration';

export interface PlanTabProps {
  plan: Plan | null;
  detail: MissionDetail | undefined;
  phaseOutputs: PhaseOutput[];
  missionEvents: FeedEvent[];
  artifactItems: MissionArtifactItem[];
  totalEstimatedCost: number;
  modelUsage: ModelUsageSummary;
  missionIsRunning: boolean;
  refreshDetail: (workflowId: string) => Promise<void>;
  workflowId: string;
}

export function PlanTab({
  plan,
  detail,
  phaseOutputs,
  missionEvents,
  artifactItems,
  totalEstimatedCost,
  modelUsage,
  missionIsRunning,
  refreshDetail,
  workflowId,
}: PlanTabProps) {
  return (
        <div className="card">
          <h3>Plan</h3>
          {!plan ? (
            <div className="empty-state">
              {detail?.planLoadError ? (
                <>
                  <p>Could not load the mission plan.</p>
                  <p className="muted" style={{ marginTop: 4 }}>{detail.planLoadError}</p>
                  <button
                    onClick={() => void refreshDetail(workflowId)}
                    style={{ marginTop: 8 }}
                  >
                    Refresh plan
                  </button>
                </>
              ) : (
                detail?.status === 'running' || (
                  !['failed', 'completed', 'incomplete', 'canceled'].includes(detail?.status || '') &&
                  missionEvents.some((event) => event.type === 'planner_started')
                )
                  ? 'The planning agent is developing a plan for this mission. This can take a little while while providers respond.'
                  : 'No plan recorded for this mission.'
              )}
            </div>
          ) : (
            <div className="plan-view">
              {plan.summary && (
                <p className="plan-summary">{plan.summary}</p>
              )}
              <div className="plan-meta">
                {detail?.startedAt && (
                  <MissionDuration
                    startedAt={detail.startedAt}
                    completedAt={detail.completedAt}
                    active={missionIsRunning}
                    precise
                  />
                )}
                {totalEstimatedCost > 0 && (
                  <span>
                    <strong>Cost:</strong> ${totalEstimatedCost.toFixed(4)} USD
                  </span>
                )}
                {modelUsage.calls > 0 && totalEstimatedCost === 0 && (
                  <span><strong>Cost:</strong> Free</span>
                )}
                <span>
                  <strong>Phases:</strong> {plan.phases.length}
                </span>
              </div>
              <ol className="plan-phases">
                {plan.phases.map((phase) => {
                  const phaseStatus = derivePhaseStatus(phase, phaseOutputs, missionEvents, detail?.status) || phaseOutputs.find((p) => p.phaseId === phase.id)?.status;
                return (
                  <li
                    key={phase.id}
                    className={`plan-phase ${phaseStatus || ''}`}
                  >
                      <div className="plan-phase-header">
                        <strong>{phase.name}</strong>
                        {phase.requiresApproval && (
                          <span className="badge">requires approval</span>
                        )}
                        {phaseStatus && (
                          <span className={`badge ${phaseStatus}`}>
                            {phaseStatus}
                          </span>
                        )}
                      </div>
                      {phase.goal && <p className="muted">{phase.goal}</p>}
                      <ul className="plan-tasks">
                        {phase.tasks.map((task) => {
                          const taskStatus = getTaskStatus(task, phase.id, phaseOutputs, missionEvents, detail?.status);
                          const taskArtifacts = artifactItems.filter((artifact) =>
                            artifact.kind === 'produced'
                            && artifact.phaseId === phase.id
                            && artifact.taskId === task.id
                          );
                          return (
                            <li
                              key={task.id}
                              className={`plan-task ${taskStatus || ''}`}
                            >
                              <div>
                                <strong>{userFacingTaskTitle(task.title, task.id)}</strong>
                                {task.description && (
                                  <p className="muted">{task.description}</p>
                                )}
                              </div>
                              <div className="plan-task-meta">
                                {task.agentRole && (
                                  <span className="badge">🤖 {missionAgentRoleLabel(task.agentRole)}</span>
                                )}
                                {taskStatus && (
                                  <span className={`badge ${taskStatus}`}>
                                    {taskStatus}
                                  </span>
                                )}
                                {taskArtifacts.length > 0 && taskArtifacts.map((artifact) => (
                                  <a
                                    key={artifact.id}
                                    href={artifact.url || `#artifact-${artifact.id}`}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="badge"
                                    style={{ textDecoration: 'underline', color: 'inherit' }}
                                  >
                                    📎 {artifact.name}
                                  </a>
                                ))}
                              </div>
                              {(task.expectedArtifacts?.length || taskArtifacts.length > 0) && (
                                <div style={{ marginTop: 4 }}>
                                   {(task.expectedArtifacts || []).filter((artifact) =>
                                     !taskArtifacts.some((produced) => produced.name === artifact),
                                   ).map((artifact) => (
                                     <span key={`expected-${artifact}`} className="badge expected">
                                       Needed: {artifact}
                                     </span>
                                   ))}
                                    {taskArtifacts.map((artifact) => (
                                      <a
                                        key={artifact.id}
                                        href={artifact.url || `#artifact-${artifact.id}`}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="badge produced"
                                        style={{ textDecoration: 'underline', color: 'inherit', marginLeft: 6 }}
                                      >
                                        Produced: {artifact.name}
                                      </a>
                                    ))}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
        </div>
  );
}

export default PlanTab;
