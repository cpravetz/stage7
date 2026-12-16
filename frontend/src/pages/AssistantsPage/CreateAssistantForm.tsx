import { useState } from "react";
import { postJSON } from "../../utils/api";
import type { Assistant, KnowledgeEntry } from "./types";
import {
  KnowledgeSection,
  BehaviorRulesSection,
  BaseFormFields,
  useKnowledgeState,
  useTransactionGuidanceState,
} from "./AssistantFormFields";

interface CreateAssistantFormProps {
  onCreated: (assistant: Assistant) => void;
  onError: (message: string | null) => void;
  onClose: () => void;
}

export function CreateAssistantForm({
  onCreated,
  onError,
  onClose,
}: CreateAssistantFormProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [registering, setRegistering] = useState(false);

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
  } = useKnowledgeState();

  const {
    transactionGuidance,
    setTransactionGuidance,
    transactionInput,
    setTransactionInput,
    addTransactionGuidance,
    removeTransactionGuidance,
  } = useTransactionGuidanceState();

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
      setName("");
      setDescription("");
      setSystemPrompt("");
      setKnowledge([]);
      setKnowledgeTitle("");
      setKnowledgeContent("");
      setKnowledgeSource("");
      setTransactionGuidance([]);
      setTransactionInput("");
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
        <BaseFormFields
          name={name}
          setName={setName}
          description={description}
          setDescription={setDescription}
          systemPrompt={systemPrompt}
          setSystemPrompt={setSystemPrompt}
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
        <button type="submit" disabled={registering}>
          {registering ? "Creating…" : "Create Assistant"}
        </button>
      </form>
    </div>
  );
}