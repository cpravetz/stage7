import { useState } from 'react';
import { putJSON } from '../../utils/api';
import type { Assistant, KnowledgeEntry } from './types';

interface EditAssistantFormProps {
  assistant: Assistant;
  onUpdated: (assistant: Assistant) => void;
  onCancel: () => void;
  onError: (message: string | null) => void;
}

interface EditForm {
  name?: string;
  description?: string;
  systemPrompt?: string;
  knowledge?: KnowledgeEntry[];
  transactionGuidance?: string[];
}

/** Inline editor for an existing assistant's instructions, knowledge and behavior rules. */
export function EditAssistantForm({ assistant, onUpdated, onCancel, onError }: EditAssistantFormProps) {
  const assistantId = assistant.id;
  const [editForm, setEditForm] = useState<EditForm>({
    name: assistant.name,
    description: assistant.description,
    systemPrompt: assistant.systemPrompt,
    knowledge: assistant.knowledge,
    transactionGuidance: assistant.transactionGuidance,
  });
  const [editKnowledgeTitle, setEditKnowledgeTitle] = useState('');
  const [editKnowledgeContent, setEditKnowledgeContent] = useState('');
  const [editKnowledgeSource, setEditKnowledgeSource] = useState('');
  const [editTransactionInput, setEditTransactionInput] = useState('');

  const addEditKnowledge = () => {
    if (!editKnowledgeTitle.trim() || !editKnowledgeContent.trim()) return;
    setEditForm({
      ...editForm,
      knowledge: [
        ...(editForm.knowledge || []),
        {
          id: `knowledge-${Date.now()}`,
          title: editKnowledgeTitle.trim(),
          content: editKnowledgeContent.trim(),
          source: editKnowledgeSource.trim() || undefined,
        },
      ],
    });
    setEditKnowledgeTitle('');
    setEditKnowledgeContent('');
    setEditKnowledgeSource('');
  };

  const removeEditKnowledge = (idx: number) => {
    setEditForm({ ...editForm, knowledge: (editForm.knowledge || []).filter((_, i) => i !== idx) });
  };

  const addEditTransactionGuidance = () => {
    if (!editTransactionInput.trim()) return;
    setEditForm({
      ...editForm,
      transactionGuidance: [...(editForm.transactionGuidance || []), editTransactionInput.trim()],
    });
    setEditTransactionInput('');
  };

  const removeEditTransactionGuidance = (idx: number) => {
    setEditForm({
      ...editForm,
      transactionGuidance: (editForm.transactionGuidance || []).filter((_, i) => i !== idx),
    });
  };

  const handleUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assistantId) return;
    onError(null);
    try {
      const data = await putJSON<Assistant>(`/api/workers/assistants/${assistantId}`, editForm);
      onUpdated(data);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to update assistant');
    }
  };

  return (
    <div className="card edit-card">
      <h3>Edit Assistant: {assistantId}</h3>
      <form onSubmit={handleUpdate} className="form">
        <input type="text" placeholder="Name" value={editForm.name || ''} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} />
        <textarea placeholder="Description" value={editForm.description || ''} onChange={(e) => setEditForm({ ...editForm, description: e.target.value })} rows={3} />
        <textarea placeholder="Instructions" value={editForm.systemPrompt || ''} onChange={(e) => setEditForm({ ...editForm, systemPrompt: e.target.value })} rows={6} />

        <div className="tool-binding-section">
          <h4>Knowledge</h4>
          <div className="input-row">
            <input type="text" placeholder="Title" value={editKnowledgeTitle} onChange={(e) => setEditKnowledgeTitle(e.target.value)} className="flex-grow" />
            <input type="text" placeholder="Source (optional)" value={editKnowledgeSource} onChange={(e) => setEditKnowledgeSource(e.target.value)} className="flex-grow" />
          </div>
          <textarea placeholder="Enter the knowledge text…" value={editKnowledgeContent} onChange={(e) => setEditKnowledgeContent(e.target.value)} rows={4} />
          <button type="button" onClick={addEditKnowledge} className="secondary">Add Knowledge</button>
          {(editForm.knowledge || []).length > 0 && (
            <ul className="tool-list">
              {(editForm.knowledge || []).map((k, idx) => (
                <li key={k.id || idx}>
                  <strong>{k.title}</strong>: {k.content.slice(0, 100)}{k.content.length > 100 ? '...' : ''}
                  <button type="button" onClick={() => removeEditKnowledge(idx)} className="remove-btn" aria-label="Remove knowledge entry">&times;</button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="tool-binding-section">
          <h4>Behavior Rules</h4>
          <div className="input-row">
            <input type="text" placeholder="Behavior rule (e.g. Always confirm before booking)" value={editTransactionInput} onChange={(e) => setEditTransactionInput(e.target.value)} className="flex-grow" />
            <button type="button" onClick={addEditTransactionGuidance}>Add</button>
          </div>
          {(editForm.transactionGuidance || []).length > 0 && (
            <ul className="tool-list">
              {(editForm.transactionGuidance || []).map((g, idx) => (
                <li key={idx}>
                  {g}
                  <button type="button" onClick={() => removeEditTransactionGuidance(idx)} className="remove-btn" aria-label="Remove behavior rule">&times;</button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="button-row">
          <button type="submit">Save Changes</button>
          <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
        </div>
      </form>
    </div>
  );
}
