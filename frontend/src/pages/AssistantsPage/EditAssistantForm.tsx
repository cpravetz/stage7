import { useState } from 'react';
import { putJSON } from '../../utils/api';
import type { Assistant, KnowledgeEntry } from './types';
import {
  KnowledgeSection,
  BehaviorRulesSection,
  BaseFormFields,
  useKnowledgeState,
  useTransactionGuidanceState,
} from './AssistantFormFields';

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

export function EditAssistantForm({ assistant, onUpdated, onCancel, onError }: EditAssistantFormProps) {
  const assistantId = assistant.id;
  const [editForm, setEditForm] = useState<EditForm>({
    name: assistant.name,
    description: assistant.description,
    systemPrompt: assistant.systemPrompt,
    knowledge: assistant.knowledge,
    transactionGuidance: assistant.transactionGuidance,
  });

  const {
    knowledge,
    setKnowledge,
    knowledgeTitle,
    setKnowledgeTitle,
    knowledgeContent,
    setKnowledgeContent,
    knowledgeSource,
    setKnowledgeSource,
    addKnowledge,
    removeKnowledge,
  } = useKnowledgeState(assistant.knowledge || []);

  const {
    transactionGuidance,
    setTransactionGuidance,
    transactionInput,
    setTransactionInput,
    addTransactionGuidance,
    removeTransactionGuidance,
  } = useTransactionGuidanceState(assistant.transactionGuidance || []);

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
        <BaseFormFields
          name={editForm.name || ''}
          setName={(value) => setEditForm({ ...editForm, name: value })}
          description={editForm.description || ''}
          setDescription={(value) => setEditForm({ ...editForm, description: value })}
          systemPrompt={editForm.systemPrompt || ''}
          setSystemPrompt={(value) => setEditForm({ ...editForm, systemPrompt: value })}
        />
        <KnowledgeSection
          knowledge={knowledge}
          onChange={setKnowledge}
          knowledgeTitle={knowledgeTitle}
          setKnowledgeTitle={setKnowledgeTitle}
          knowledgeContent={knowledgeContent}
          setKnowledgeContent={setKnowledgeContent}
          knowledgeSource={knowledgeSource}
          setKnowledgeSource={setKnowledgeSource}
          onAdd={addKnowledge}
          onRemove={removeKnowledge}
        />
        <BehaviorRulesSection
          transactionGuidance={transactionGuidance}
          onChange={setTransactionGuidance}
          transactionInput={transactionInput}
          setTransactionInput={setTransactionInput}
          onAdd={addTransactionGuidance}
          onRemove={removeTransactionGuidance}
        />
        <div className="button-row">
          <button type="submit">Save Changes</button>
          <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
        </div>
      </form>
    </div>
  );
}