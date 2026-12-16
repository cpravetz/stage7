import type { MissionAction } from '../hooks/useMissionActions';

interface MissionRowActionsProps {
  status: string;
  workflowId: string;
  missionLabel: string;
  onAction: (workflowId: string, action: MissionAction) => Promise<void>;
  onRetry: (workflowId: string) => Promise<void>;
  onDelete: (workflowId: string) => Promise<void>;
}

export function MissionRowActions({
  status,
  workflowId,
  missionLabel,
  onAction,
  onRetry,
  onDelete,
}: MissionRowActionsProps) {
  const normalizedStatus = status.toLowerCase();
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {['paused', 'pending', 'awaiting_review'].includes(normalizedStatus) && (
        <button className="small" onClick={() => onAction(workflowId, 'start')} title="Start mission">
          Resume
        </button>
      )}
      {normalizedStatus === 'running' && (
        <button className="small" onClick={() => onAction(workflowId, 'pause')} title="Pause mission">
          Pause
        </button>
      )}
      {['running', 'pausing', 'paused'].includes(normalizedStatus) && (
        <button className="danger small" onClick={() => onAction(workflowId, 'stop')} title="Stop mission">
          Stop
        </button>
      )}
      {['failed', 'incomplete', 'canceled'].includes(normalizedStatus) && (
        <button
          className="secondary small"
          onClick={async () => { await onRetry(workflowId); }}
          title="Retry mission"
        >
          Retry
        </button>
      )}
      <button className="danger small" onClick={() => onDelete(workflowId)} aria-label={`Delete mission ${missionLabel}`}>
        Delete
      </button>
    </div>
  );
}
