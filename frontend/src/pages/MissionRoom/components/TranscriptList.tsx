import { useEffect, useRef } from 'react';
import type { TranscriptTurn } from '../../../utils/missionEvents';
import { iconForType, renderTextWithLinks } from '../utils/missionRoomHelpers';
import type { PendingApprovalInfo, PendingPhaseApprovalState } from '../utils/missionRoomHelpers';

interface TranscriptListProps {
  transcript: TranscriptTurn[];
  detailLoading: boolean;
  detail: { output?: { outputs?: { pendingInteraction?: unknown } } } | undefined;
  pendingApproval: PendingApprovalInfo | null;
  pendingPhaseApprovalState: PendingPhaseApprovalState;
  handleApprove: () => Promise<void>;
  handleReject: () => Promise<void>;
}

export function TranscriptList({
  transcript,
  detailLoading,
  detail,
  pendingApproval,
  pendingPhaseApprovalState,
  handleApprove,
  handleReject,
}: TranscriptListProps) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptSticksToBottom = useRef(true);

  useEffect(() => {
    const element = transcriptRef.current;
    if (element && transcriptSticksToBottom.current) {
      element.scrollTo({ top: element.scrollHeight });
    }
  }, [transcript.length]);

  return (
    <div
      className="transcript"
      ref={transcriptRef}
      onScroll={(event) => {
        const element = event.currentTarget;
        transcriptSticksToBottom.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      }}
    >
      {detailLoading && !detail ? (
        <div className="loading">Loading mission...</div>
      ) : transcript.length === 0 ? (
        <div className="empty-state">
          <p>No conversation yet.</p>
          <p className="muted">Mission events and your messages will appear here.</p>
        </div>
      ) : (
        transcript.map((turn) => (
          <div key={turn.id} className={`turn turn-${turn.role}`}>
            <div className="turn-meta">
              <strong>{turn.label}</strong>
              <span className="muted">
                {new Date(turn.timestamp).toLocaleTimeString()}
              </span>
            </div>
            <div className="turn-body">
              {turn.lines.map((line, idx) => (
                <div key={idx} className={`turn-line ${line.kind}`}>
                  <span className="turn-icon">{iconForType(line.type)}</span>
                  <span className="turn-line-text">{renderTextWithLinks(line.text)}</span>
                  {line.approval && pendingApproval?.phaseId === line.approval.phaseId && (
                    <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                      <button
                        onClick={handleApprove}
                        disabled={!pendingPhaseApprovalState.ready || pendingApproval?.phaseId !== line.approval.phaseId}
                      >
                        Approve
                      </button>
                      <button className="danger" onClick={handleReject}>Reject</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}