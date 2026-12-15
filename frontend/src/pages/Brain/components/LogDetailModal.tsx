import { useEffect } from 'react';
import { BrainLogEntry } from '../utils/brainHelpers';
import { formatDuration } from '../utils/brainHelpers';

export interface LogDetailModalProps {
  entry: BrainLogEntry | null;
  onClose: () => void;
}

export const LogDetailModal = ({ entry, onClose }: LogDetailModalProps) => {
  useEffect(() => {
    if (!entry) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [entry, onClose]);

  if (!entry) return null;

  return (
    <div
      className="modal-overlay"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.6)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
      }}
    >
      <div
        className="modal"
        onClick={(e) => e.stopPropagation()}
        style={{
          background: '#1e293b',
          padding: '20px',
          borderRadius: '8px',
          maxWidth: '700px',
          width: '90%',
          maxHeight: '80vh',
          overflow: 'auto',
        }}
      >
        <h3>LLM Call Details</h3>
        <p>
          <strong>Time:</strong> {new Date(entry.timestamp).toLocaleString()}
        </p>
        <p>
          <strong>Status:</strong> {entry.type}
        </p>
        <p>
          <strong>Provider:</strong> {entry.provider || '—'}
        </p>
        <p>
          <strong>Model:</strong> {entry.model || '—'}
        </p>
        <p>
          <strong>Duration:</strong> {formatDuration(entry.durationMs)}
        </p>
        <p>
          <strong>Tokens:</strong> {entry.tokensUsed || '—'}
        </p>
        <p>
          <strong>Estimated Cost:</strong> {entry.estimatedCost ?? '—'}
        </p>
        {entry.missionId && (
          <p>
            <strong>Mission:</strong> {entry.missionId}
          </p>
        )}
        {entry.content && (
          <>
            <h4>Response</h4>
            <pre
              style={{
                whiteSpace: 'pre-wrap',
                fontSize: '12px',
                background: 'rgba(0,0,0,0.3)',
                padding: '8px',
                borderRadius: '4px',
              }}
            >
              {entry.content}
            </pre>
          </>
        )}
        {entry.prompt && (
          <>
            <h4>Prompt</h4>
            <pre
              style={{
                whiteSpace: 'pre-wrap',
                fontSize: '12px',
                background: 'rgba(0,0,0,0.3)',
                padding: '8px',
                borderRadius: '4px',
              }}
            >
              {entry.prompt}
            </pre>
          </>
        )}
        {entry.promptPreview && !entry.prompt && (
          <>
            <h4>Prompt Preview</h4>
            <pre style={{ whiteSpace: 'pre-wrap', fontSize: '12px' }}>{entry.promptPreview}</pre>
          </>
        )}
        {entry.error && (
          <>
            <h4>Error</h4>
            <pre style={{ whiteSpace: 'pre-wrap', fontSize: '12px', color: '#ef4444' }}>{entry.error}</pre>
          </>
        )}
        <button className="secondary" onClick={onClose} style={{ marginTop: '12px' }}>
          Close
        </button>
      </div>
    </div>
  );
};
