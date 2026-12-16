interface MissionsBatchBarProps {
  selected: Set<string>;
  onClearSelection: () => void;
  batchDeleting: boolean;
  onDeleteSelected: () => Promise<void>;
}

export function MissionsBatchBar({
  selected,
  onClearSelection,
  batchDeleting,
  onDeleteSelected,
}: MissionsBatchBarProps) {
  return (
    <div className="mission-batch-bar">
      <span>
        <strong>{selected.size}</strong> mission
        {selected.size === 1 ? '' : 's'} selected
      </span>
      <div style={{ display: 'flex', gap: 8 }}>
        <button
          className="secondary small"
          onClick={onClearSelection}
          disabled={batchDeleting}
        >
          Clear selection
        </button>
        <button
          className="danger small"
          onClick={onDeleteSelected}
          disabled={batchDeleting}
        >
          {batchDeleting ? 'Deleting…' : 'Delete selected'}
        </button>
      </div>
    </div>
  );
}
