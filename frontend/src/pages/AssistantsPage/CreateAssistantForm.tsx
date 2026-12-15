import { useState } from "react";
import { postJSON } from "../../utils/api";
import type { Assistant, KnowledgeEntry } from "./types";

interface CreateAssistantFormProps {
  onCreated: (assistant: Assistant) => void;
  onError: (message: string | null) => void;
  onClose: () => void;
}

/** Form for registering a new assistant (name, instructions, knowledge, behavior rules). */
export function CreateAssistantForm({
  onCreated,
  onError,
  onClose,
}: CreateAssistantFormProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [knowledge, setKnowledge] = useState<KnowledgeEntry[]>([]);
  const [knowledgeTitle, setKnowledgeTitle] = useState("");
  const [knowledgeContent, setKnowledgeContent] = useState("");
  const [knowledgeSource, setKnowledgeSource] = useState("");
  const [transactionGuidance, setTransactionGuidance] = useState<string[]>([]);
  const [transactionInput, setTransactionInput] = useState("");
  const [registering, setRegistering] = useState(false);

  const addKnowledge = () => {
    if (!knowledgeTitle.trim() || !knowledgeContent.trim()) return;
    setKnowledge([
      ...knowledge,
      {
        id: `knowledge-${Date.now()}`,
        title: knowledgeTitle.trim(),
        content: knowledgeContent.trim(),
        source: knowledgeSource.trim() || undefined,
      },
    ]);
    setKnowledgeTitle("");
    setKnowledgeContent("");
    setKnowledgeSource("");
  };

  const removeKnowledge = (idx: number) => {
    setKnowledge(knowledge.filter((_, i) => i !== idx));
  };

  const addTransactionGuidance = () => {
    if (!transactionInput.trim()) return;
    setTransactionGuidance([...transactionGuidance, transactionInput.trim()]);
    setTransactionInput("");
  };

  const removeTransactionGuidance = (idx: number) => {
    setTransactionGuidance(transactionGuidance.filter((_, i) => i !== idx));
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegistering(true);
    onError(null);
    try {
      const data = await postJSON<Assistant>("/api/workers/assistants", {
        id: `assistant-${Date.now()}`,
        tenantId: "tenant-1",
        name,
        description,
        systemPrompt: systemPrompt || "You are a helpful assistant.",
        knowledge,
        transactionGuidance,
        metadata: {},
      });
      setName('');
      setDescription('');
      setSystemPrompt('');
      setKnowledge([]);
      setKnowledgeTitle('');
      setKnowledgeContent('');
      setKnowledgeSource('');
      setTransactionGuidance([]);
      setTransactionInput('');
      onCreated(data);
    } catch (err) {
      onError(
        err instanceof Error ? err.message : "Failed to create assistant",
      );
    } finally {
      setRegistering(false);
    }
  };

  return (
    <div className="card">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <h3>Create Assistant</h3>
        <button
          type="button"
          className="close-btn"
          onClick={onClose}
          aria-label="Close registration panel"
        >
          &times;
        </button>
      </div>
      <form onSubmit={handleRegister} className="form">
        <input
          type="text"
          placeholder="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
        <textarea
          placeholder="Description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          required
          rows={3}
        />
        <p className="hint">
          The model is auto-selected at runtime; no model assignment needed at
          creation.
        </p>
        <textarea
          placeholder="Instructions"
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          rows={6}
        />

        <div className="tool-binding-section">
          <h4>Knowledge</h4>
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
            placeholder="Enter the knowledge text…"
            value={knowledgeContent}
            onChange={(e) => setKnowledgeContent(e.target.value)}
            rows={4}
          />
          <button type="button" onClick={addKnowledge} className="secondary">
            Add Knowledge
          </button>
          {knowledge.length > 0 && (
            <ul className="tool-list">
              {knowledge.map((k, idx) => (
                <li key={k.id || idx}>
                  <strong>{k.title}</strong>: {k.content.slice(0, 100)}
                  {k.content.length > 100 ? "..." : ""}
                  <button
                    type="button"
                    onClick={() => removeKnowledge(idx)}
                    className="remove-btn"
                    aria-label="Remove knowledge entry"
                  >
                    &times;
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="tool-binding-section">
          <h4>Behavior Rules</h4>
          <div className="input-row">
            <input
              type="text"
              placeholder="Behavior rule (e.g. Always confirm before booking)"
              value={transactionInput}
              onChange={(e) => setTransactionInput(e.target.value)}
              className="flex-grow"
            />
            <button type="button" onClick={addTransactionGuidance}>
              Add
            </button>
          </div>
          {transactionGuidance.length > 0 && (
            <ul className="tool-list">
              {transactionGuidance.map((g, idx) => (
                <li key={idx}>
                  {g}
                  <button
                    type="button"
                    onClick={() => removeTransactionGuidance(idx)}
                    className="remove-btn"
                    aria-label="Remove behavior rule"
                  >
                    &times;
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <button type="submit" disabled={registering}>
          {registering ? "Creating…" : "Create Assistant"}
        </button>
      </form>
    </div>
  );
}
