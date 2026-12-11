import { useState } from 'react';
import { CONFIG_LABEL_MAP } from '../utils/workspaceHelpers';
import { sfHumanizeKey as humanizeKey } from '../components/SchemaFields';

interface ConfigurationPanelProps {
  editingSystemPrompt: string;
  setEditingSystemPrompt: (value: string) => void;
  transactionGuidanceEntries: string[];
  transactionInput: string;
  setTransactionInput: (value: string) => void;
  addTransactionGuidance: () => void;
  removeTransactionGuidance: (idx: number) => void;
  knowledgeEntries: Array<{ id: string; title: string; content: string; source?: string }>;
  knowledgeTitle: string;
  setKnowledgeTitle: (value: string) => void;
  knowledgeContent: string;
  setKnowledgeContent: (value: string) => void;
  knowledgeSource: string;
  setKnowledgeSource: (value: string) => void;
  addKnowledgeEntry: () => void;
  removeKnowledgeEntry: (idx: number) => void;
  metadataConfig: Record<string, unknown>;
  setMetadataConfig: React.Dispatch<React.SetStateAction<Record<string, unknown>>>;
  saving: boolean;
  saveError: string | null;
  saveConfiguration: () => void;
}

// Assistant-definition metadata keys seeded at catalog load
// (services/worker-pool/src/data/assistantCatalog.ts). They identify where the
// assistant came from, are preserved verbatim on save, and are deliberately
// not editable here, so they are filtered out of the rows below.
const SEEDED_METADATA_KEYS = ['category', 'catalog', 'source'];

// What the editable key does, keyed by the stored metadata key. Only
// `maxIterations` changes runtime behaviour for a normal assistant: it caps
// the Brain/tool loop in AssistantExecutor (default 8 when unset/invalid).
const METADATA_KEY_DESCRIPTIONS: Record<string, string> = {
  maxIterations: 'Maximum Brain/tool iterations per run (default 8 when unset).',
  entityId: 'Memory slot to read/write. Leave unset to use this assistant\'s own slot.',
};

const isScalar = (value: unknown): boolean =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value);

export const ConfigurationPanel = ({
  editingSystemPrompt,
  setEditingSystemPrompt,
  transactionGuidanceEntries,
  transactionInput,
  setTransactionInput,
  addTransactionGuidance,
  removeTransactionGuidance,
  knowledgeEntries,
  knowledgeTitle,
  setKnowledgeTitle,
  knowledgeContent,
  setKnowledgeContent,
  knowledgeSource,
  setKnowledgeSource,
  addKnowledgeEntry,
  removeKnowledgeEntry,
  metadataConfig,
  setMetadataConfig,
  saving,
  saveError,
  saveConfiguration,
}: ConfigurationPanelProps) => {
  const [newMetadataKey, setNewMetadataKey] = useState('');

  const editableMetadata = Object.entries(metadataConfig).filter(
    ([k]) => !SEEDED_METADATA_KEYS.includes(k.toLowerCase()),
  );

  const addMetadataKey = () => {
    const key = newMetadataKey.trim();
    if (!key || key in metadataConfig) return;
    setMetadataConfig((prev) => ({ ...prev, [key]: '' }));
    setNewMetadataKey('');
  };

  return (
    <div className="config-panel">
      {/* Instructions and Knowledge are long text payloads: they own the full
          page width instead of sharing a two-column row. */}
      <div className="card">
        <h3>Instructions</h3>
        <p className="hint">
          Edit the base instructions for this assistant. Domain-specific knowledge
          and behavior rules are appended at execution time.
        </p>
        <textarea
          className="config-textarea"
          placeholder="Instructions"
          value={editingSystemPrompt}
          onChange={(e) => setEditingSystemPrompt(e.target.value)}
          rows={12}
        />
      </div>

      <div className="card">
        <h3>Knowledge</h3>
        <p className="hint">
          Add domain-specific knowledge that will be injected into the assistant's
          context at execution time.
        </p>
        <div className="input-row">
          <input
            type="text"
            placeholder="Title"
            value={knowledgeTitle}
            onChange={(e) => setKnowledgeTitle(e.target.value)}
            className="flex-grow"
          />
          <input
            type="text"
            placeholder="Source (optional)"
            value={knowledgeSource}
            onChange={(e) => setKnowledgeSource(e.target.value)}
            className="flex-grow"
          />
        </div>
        <textarea
          className="config-textarea"
          placeholder="Enter the knowledge text…"
          value={knowledgeContent}
          onChange={(e) => setKnowledgeContent(e.target.value)}
          rows={8}
        />
        <button type="button" onClick={addKnowledgeEntry} className="secondary">
          Add Knowledge
        </button>
        {knowledgeEntries.length > 0 ? (
          <ul className="tool-list">
            {knowledgeEntries.map((k, idx) => (
              <li key={k.id || idx}>
                <div>
                  <strong>{k.title}</strong>
                  <p>{k.content.slice(0, 120)}{k.content.length > 120 ? '…' : ''}</p>
                  {k.source && <p className="muted">Source: {k.source}</p>}
                </div>
                <button type="button" onClick={() => removeKnowledgeEntry(idx)} className="remove-btn" aria-label="Remove knowledge entry">
                  &times;
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No knowledge entries.</p>
        )}
      </div>

      <div className="grid two-col">
        <div className="card">
          <h3>Behavior Rules</h3>
          <p className="hint">
            Rules that are injected into the instructions at execution time to guide
            behavior during interactions (e.g. "always confirm before booking").
          </p>
          <div className="input-row">
            <input
              type="text"
              placeholder="Behavior rule"
              value={transactionInput}
              onChange={(e) => setTransactionInput(e.target.value)}
              className="flex-grow"
            />
            <button type="button" onClick={addTransactionGuidance}>
              Add
            </button>
          </div>
          {transactionGuidanceEntries.length > 0 ? (
            <ul className="tool-list">
              {transactionGuidanceEntries.map((g, idx) => (
                <li key={idx}>
                  {g}
                  <button type="button" onClick={() => removeTransactionGuidance(idx)} className="remove-btn" aria-label="Remove behavior rule">
                    &times;
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No behavior rules.</p>
          )}
        </div>

        <div className="card">
          <h3>Assistant Configuration</h3>
          <p className="hint">
            Execution parameters stored in the assistant definition's metadata.
            The only key that normally matters is{' '}
            <code>maxIterations</code> — the cap on Brain/tool iterations per
            run (default 8). Keys seeded with the catalog (<code>category</code>,{' '}
            <code>catalog</code>, <code>source</code>) identify the assistant's
            origin, are not shown here, and are kept unchanged when you save.
            Any other key you add is stored but has no effect unless the
            runtime reads that exact key name.
          </p>
          {editableMetadata.length === 0 ? (
            <p className="muted">No metadata configured.</p>
          ) : (
            <div className="config-metadata-list">
              {editableMetadata.map(([k, v]) => (
                <div key={k} className="config-metadata-row">
                  <label className="config-metadata-label" title={METADATA_KEY_DESCRIPTIONS[k]}>
                    {CONFIG_LABEL_MAP[k] || humanizeKey(k)}
                  </label>
                  {isScalar(v) ? (
                    <input
                      type="text"
                      className="flex-grow"
                      inputMode={k === 'maxIterations' ? 'numeric' : undefined}
                      aria-label={CONFIG_LABEL_MAP[k] || humanizeKey(k)}
                      value={String(v ?? '')}
                      onChange={(e) => setMetadataConfig((prev) => ({ ...prev, [k]: e.target.value }))}
                    />
                  ) : (
                    <input
                      type="text"
                      className="flex-grow"
                      aria-label={`${k} (managed automatically)`}
                      value={JSON.stringify(v)}
                      readOnly
                      title="Structured value managed by the runtime — not editable here"
                    />
                  )}
                  <button className="remove-btn" onClick={() => { const n = { ...metadataConfig }; delete n[k]; setMetadataConfig(n); }} aria-label="Remove metadata entry">&times;</button>
                  {METADATA_KEY_DESCRIPTIONS[k] && (
                    <p className="hint config-metadata-description">{METADATA_KEY_DESCRIPTIONS[k]}</p>
                  )}
                  {!isScalar(v) && (
                    <p className="hint config-metadata-description">
                      Structured value managed by the runtime — not editable here.
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="input-row" style={{ marginTop: 12 }}>
            <input
              type="text"
              className="flex-grow"
              placeholder="New metadata key, e.g. maxIterations"
              aria-label="New metadata key"
              value={newMetadataKey}
              onChange={(e) => setNewMetadataKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') addMetadataKey();
              }}
            />
            <button type="button" onClick={addMetadataKey}>
              Add Key
            </button>
          </div>
          <p className="hint">
            Add a key, then type its value in the row that appears above.
          </p>
        </div>
      </div>

      <div className="button-row" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
        <button onClick={saveConfiguration} disabled={saving}>
          {saving ? 'Saving…' : 'Save Changes'}
        </button>
      </div>
      {saveError && <div className="error-banner">{saveError}</div>}
    </div>
  );
};
