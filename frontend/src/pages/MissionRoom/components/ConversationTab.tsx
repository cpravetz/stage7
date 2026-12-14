import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type { MissionDetail } from '../../../stores/missionsStore';
import type { TranscriptTurn } from '../../../utils/missionEvents';
import {
  iconForType,
  renderTextWithLinks,
  type PendingApprovalInfo,
  type PendingPhaseApprovalState,
} from '../utils/missionRoomHelpers';

export interface ConversationTabProps {
  transcript: TranscriptTurn[];
  detailLoading: boolean | undefined;
  detail: MissionDetail | undefined;
  pendingApproval: PendingApprovalInfo | null;
  pendingPhaseApprovalState: PendingPhaseApprovalState;
  handleApprove: () => Promise<void>;
  handleReject: () => Promise<void>;
  messageText: string;
  setMessageText: Dispatch<SetStateAction<string>>;
  sendMessage: () => Promise<void>;
  sending: boolean;
  sendError: string | null;
}

export function ConversationTab({
  transcript,
  detailLoading,
  detail,
  pendingApproval,
  pendingPhaseApprovalState,
  handleApprove,
  handleReject,
  messageText,
  setMessageText,
  sendMessage,
  sending,
  sendError,
}: ConversationTabProps) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptSticksToBottom = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const element = transcriptRef.current;
    if (element && transcriptSticksToBottom.current) {
      element.scrollTo({ top: element.scrollHeight });
    }
  }, [transcript.length]);

  return (
        <div className="card mission-conversation">
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ flex: 1 }}>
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
            </div>
          </div>
          {!detail?.output?.outputs?.pendingInteraction && (
            <div className="composer">
              {sendError && <div className="error-banner">{sendError}</div>}
              <textarea
                ref={inputRef}
                value={messageText}
                onChange={(e) => setMessageText(e.target.value)}
                placeholder="Send messages to the mission (agent outputs stream here)..."
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    sendMessage();
                  }
                }}
                rows={3}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="muted">Cmd/Ctrl+Enter to send</span>
                <button onClick={sendMessage} disabled={sending || Boolean(detail?.output?.outputs?.pendingInteraction)}>
                  {sending ? 'Sending...' : 'Send'}
                </button>
              </div>
            </div>
          )}
        </div>
  );
}

export default ConversationTab;
