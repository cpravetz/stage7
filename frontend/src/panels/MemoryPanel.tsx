import { deriveMemoryEntries } from '../lib/memoryEntries';

interface MemoryPanelProps {
  memoryContext: Record<string, unknown>;
  // Plain setter (not Dispatch<SetStateAction>): the panel only ever sets a
  // whole new blob, and EntityWorkspace binds edits to the autosave through it.
  setMemoryContext: (value: Record<string, unknown>) => void;
}

export const MemoryPanel = ({ memoryContext, setMemoryContext }: MemoryPanelProps) => {
  // Same derivation as the Overview count: one entry = one key inside
  // memory.context; notes are free prose, shown but not counted.
  const { entries, notes } = deriveMemoryEntries(memoryContext);

  return (
    <div className="card">
      <h3>Memory Context</h3>
      {entries.length === 0 && !notes ? (
        <p className="muted">No memory persisted.</p>
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {notes !== '' && (
            <div className="input-row">
              <label style={{ width: 160 }}>notes</label>
              <div style={{ flex: 1 }}>{notes}</div>
            </div>
          )}
          {entries.map(({ key, value }) => (
            <div key={key} className="input-row">
              <label style={{ width: 160 }}>{key}</label>
              <div style={{ flex: 1 }}>{String(typeof value === 'object' ? JSON.stringify(value) : value)}</div>
            </div>
          ))}
        </div>
      )}
      <div className="button-row">
        <button onClick={() => setMemoryContext({ ...memoryContext, context: { ...entriesToContext(entries), lastInteraction: new Date().toISOString() } })}>
          Update Timestamp
        </button>
        <button className="secondary" onClick={() => setMemoryContext({ context: {} })}>
          Clear Memory
        </button>
      </div>
    </div>
  );
};

const entriesToContext = (entries: Array<{ key: string; value: unknown }>): Record<string, unknown> =>
  Object.fromEntries(entries.map(({ key, value }) => [key, value]));
