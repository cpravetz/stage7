import type { FeedEvent } from '../../../stores/feedStore';
import type { MissionDetail } from '../../../stores/missionsStore';
import type { MissionExecutionSummary, ModelUsageSummary } from '../../../utils/missionEvents';
import type { Plan } from '../utils/missionRoomHelpers';
import { MissionDuration } from './MissionDuration';

export interface MissionSummaryProps {
  detail: MissionDetail | undefined;
  plan: Plan | null;
  modelUsage: ModelUsageSummary;
  totalEstimatedCost: number;
  artifactCount: number;
  executionSummary: MissionExecutionSummary;
  missionEvents: FeedEvent[];
  missionIsRunning: boolean;
}

export function MissionSummary({
  detail,
  plan,
  modelUsage,
  totalEstimatedCost,
  artifactCount,
  executionSummary,
  missionEvents,
  missionIsRunning,
}: MissionSummaryProps) {
  return (
      <div className="mission-summary">
        {detail?.input?.prompt && (
          <details style={{ marginRight: 16 }}>
            <summary style={{ cursor: 'pointer', color: '#38bdf8', fontWeight: 500 }}>
              Mission Brief
            </summary>
            <p className="muted" style={{ marginTop: 6, fontSize: '13px', maxWidth: 600 }}>
              {detail.input.prompt}
            </p>
          </details>
        )}
        {detail?.startedAt && (
          <MissionDuration startedAt={detail.startedAt} completedAt={detail.completedAt} active={missionIsRunning} />
        )}
        {plan && <span><strong>Phases:</strong> {plan.phases.length}</span>}
        {modelUsage.calls > 0 && (
          <span>
            <strong>Model calls:</strong> {modelUsage.calls}
            {modelUsage.tokens > 0 ? ` (${modelUsage.tokens.toLocaleString()} tokens)` : ''}
          </span>
        )}
        {totalEstimatedCost > 0 && (
          <span>
            <strong>Estimated Cost:</strong> ${totalEstimatedCost.toFixed(4)} USD
          </span>
        )}
        {modelUsage.calls > 0 && totalEstimatedCost === 0 && (
          <span><strong>Estimated Cost:</strong> Free</span>
        )}
        {artifactCount > 0 && (
          <span>
            <strong>Artifacts:</strong> {artifactCount}
          </span>
        )}
        {(executionSummary.brainCalls > 0 || executionSummary.toolCalls > 0) && (
          <span title="Agent execution health metrics">
            <strong>Agent Run:</strong>{' '}
            {executionSummary.brainCalls} Brain · {executionSummary.toolCalls} tools
            {executionSummary.retries > 0 ? ` · ${executionSummary.retries} retries` : ''}
            {executionSummary.pauses > 0 ? ` · ${executionSummary.pauses} pauses` : ''}
            {executionSummary.stalledTurns > 0 ? ` · ${executionSummary.stalledTurns} stalled` : ''}
            {executionSummary.uncertainEffects > 0 ? ` · ${executionSummary.uncertainEffects} uncertain effects` : ''}
            {executionSummary.wallMs > 0
              ? ` · ${executionSummary.wallMs >= 60_000
                ? `${Math.round(executionSummary.wallMs / 60_000)}m`
                : `${Math.round(executionSummary.wallMs / 1000)}s`}`
              : ''}
          </span>
        )}
        <span><strong>Events:</strong> {missionEvents.length}</span>
      </div>
  );
}

export default MissionSummary;
