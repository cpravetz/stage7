import { useState } from "react";
import type { KnowledgeEntry } from "./types";

export interface KnowledgeSectionProps {
  knowledge: KnowledgeEntry[];
  onChange: (knowledge: KnowledgeEntry[]) => void;
  knowledgeTitle: string;
  setKnowledgeTitle: (value: string) => void;
  knowledgeContent: string;
  setKnowledgeContent: (value: string) => void;
  knowledgeSource: string;
  setKnowledgeSource: (value: string) => void;
  onAdd: () => void;
  onRemove: (idx: number) => void;
}

export function KnowledgeSection({
  knowledge,
  onChange,
  knowledgeTitle,
  setKnowledgeTitle,
  knowledgeContent,
  setKnowledgeContent,
  knowledgeSource,
  setKnowledgeSource,
  onAdd,
  onRemove,
}: KnowledgeSectionProps) {
  return (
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
      <button type="button" onClick={onAdd} className="secondary">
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
                onClick={() => onRemove(idx)}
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
  );
}

export interface BehaviorRulesSectionProps {
  transactionGuidance: string[];
  onChange: (guidance: string[]) => void;
  transactionInput: string;
  setTransactionInput: (value: string) => void;
  onAdd: () => void;
  onRemove: (idx: number) => void;
}

export function BehaviorRulesSection({
  transactionGuidance,
  onChange,
  transactionInput,
  setTransactionInput,
  onAdd,
  onRemove,
}: BehaviorRulesSectionProps) {
  return (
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
        <button type="button" onClick={onAdd}>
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
                onClick={() => onRemove(idx)}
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
  );
}

export interface BaseFormFieldsProps {
  name: string;
  setName: (value: string) => void;
  description: string;
  setDescription: (value: string) => void;
  systemPrompt: string;
  setSystemPrompt: (value: string) => void;
}

export function BaseFormFields({
  name,
  setName,
  description,
  setDescription,
  systemPrompt,
  setSystemPrompt,
}: BaseFormFieldsProps) {
  return (
    <>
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
    </>
  );
}

export function useKnowledgeState(initialKnowledge: KnowledgeEntry[] = []) {
  const [knowledge, setKnowledge] = useState<KnowledgeEntry[]>(initialKnowledge);
  const [knowledgeTitle, setKnowledgeTitle] = useState("");
  const [knowledgeContent, setKnowledgeContent] = useState("");
  const [knowledgeSource, setKnowledgeSource] = useState("");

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

  return {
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
  };
}

export function useTransactionGuidanceState(initialGuidance: string[] = []) {
  const [transactionGuidance, setTransactionGuidance] = useState<string[]>(initialGuidance);
  const [transactionInput, setTransactionInput] = useState("");

  const addTransactionGuidance = () => {
    if (!transactionInput.trim()) return;
    setTransactionGuidance([...transactionGuidance, transactionInput.trim()]);
    setTransactionInput("");
  };

  const removeTransactionGuidance = (idx: number) => {
    setTransactionGuidance(transactionGuidance.filter((_, i) => i !== idx));
  };

  return {
    transactionGuidance,
    setTransactionGuidance,
    transactionInput,
    setTransactionInput,
    addTransactionGuidance,
    removeTransactionGuidance,
  };
}