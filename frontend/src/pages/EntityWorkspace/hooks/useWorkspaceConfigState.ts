import { useState, useCallback } from "react";
import type { KnowledgeEntry } from "../../../types/workspace";

export interface KnowledgeState {
  knowledgeEntries: Array<{ id: string; title: string; content: string; source?: string }>;
  setKnowledgeEntries: (entries: Array<{ id: string; title: string; content: string; source?: string }>) => void;
  knowledgeTitle: string;
  knowledgeContent: string;
  knowledgeSource: string;
  setKnowledgeTitle: (value: string) => void;
  setKnowledgeContent: (value: string) => void;
  setKnowledgeSource: (value: string) => void;
  addKnowledgeEntry: () => void;
  removeKnowledgeEntry: (idx: number) => void;
}

export function useKnowledgeState(initialKnowledge: Array<{ id: string; title: string; content: string; source?: string }> = []): KnowledgeState {
  const [knowledgeEntries, setKnowledgeEntries] = useState(initialKnowledge);
  const [knowledgeTitle, setKnowledgeTitle] = useState("");
  const [knowledgeContent, setKnowledgeContent] = useState("");
  const [knowledgeSource, setKnowledgeSource] = useState("");

  const addKnowledgeEntry = useCallback(() => {
    if (!knowledgeTitle.trim() || !knowledgeContent.trim()) return;
    setKnowledgeEntries((prev) => [
      ...prev,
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
  }, [knowledgeTitle, knowledgeContent, knowledgeSource, setKnowledgeEntries]);

  const removeKnowledgeEntry = useCallback((idx: number) => {
    setKnowledgeEntries((prev) => prev.filter((_, i) => i !== idx));
  }, [setKnowledgeEntries]);

  return {
    knowledgeEntries,
    setKnowledgeEntries,
    knowledgeTitle,
    setKnowledgeTitle,
    knowledgeContent,
    setKnowledgeContent,
    knowledgeSource,
    setKnowledgeSource,
    addKnowledgeEntry,
    removeKnowledgeEntry,
  };
}

export interface TransactionGuidanceState {
  transactionGuidanceEntries: string[];
  setTransactionGuidanceEntries: (entries: string[]) => void;
  transactionInput: string;
  setTransactionInput: (value: string) => void;
  addTransactionGuidance: () => void;
  removeTransactionGuidance: (idx: number) => void;
}

export function useTransactionGuidanceState(initialGuidance: string[] = []): TransactionGuidanceState {
  const [transactionGuidanceEntries, setTransactionGuidanceEntries] = useState(initialGuidance);
  const [transactionInput, setTransactionInput] = useState("");

  const addTransactionGuidance = useCallback(() => {
    if (!transactionInput.trim()) return;
    setTransactionGuidanceEntries((prev) => [...prev, transactionInput.trim()]);
    setTransactionInput("");
  }, [transactionInput, setTransactionGuidanceEntries]);

  const removeTransactionGuidance = useCallback((idx: number) => {
    setTransactionGuidanceEntries((prev) => prev.filter((_, i) => i !== idx));
  }, [setTransactionGuidanceEntries]);

  return {
    transactionGuidanceEntries,
    setTransactionGuidanceEntries,
    transactionInput,
    setTransactionInput,
    addTransactionGuidance,
    removeTransactionGuidance,
  };
}