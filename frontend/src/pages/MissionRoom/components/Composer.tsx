import type { Dispatch, SetStateAction } from 'react';
import type { MissionDetail } from '../../../stores/missionsStore';

interface ComposerProps {
  detail: MissionDetail | undefined;
  messageText: string;
  setMessageText: Dispatch<SetStateAction<string>>;
  sendMessage: () => Promise<void>;
  sending: boolean;
  sendError: string | null;
}

export function Composer({
  detail,
  messageText,
  setMessageText,
  sendMessage,
  sending,
  sendError,
}: ComposerProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);

  if (detail?.output?.outputs?.pendingInteraction) {
    return null;
  }

  return (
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
  );
}

import { useRef } from 'react';