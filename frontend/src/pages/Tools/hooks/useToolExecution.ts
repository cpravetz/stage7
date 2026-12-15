import { useCallback, useRef, useState } from 'react';
import { createExecutionEntry, runToolExecution } from './toolExecutionSteps';

export type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  [key: string]: unknown;
};

export type ExecutionResult = {
  status?: string;
  output?: unknown;
  error?: string;
  request?: {
    missingCredentials?: Array<{ key: string; label?: string }>;
  };
  [key: string]: unknown;
};

export type ExecutionHistoryEntry = {
  id: string;
  toolId: string;
  input: Record<string, unknown>;
  result: ExecutionResult | null;
  error: string | null;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
};

export type UseToolExecutionReturn = {
  executeTool: (toolId: string, input: Record<string, unknown>) => Promise<ExecutionResult | null>;
  isExecuting: boolean;
  executionResult: ExecutionResult | null;
  executionError: string | null;
  executionHistory: ExecutionHistoryEntry[];
  getExecutionHistory: (toolId?: string) => ExecutionHistoryEntry[];
  clearExecution: () => void;
  clearHistory: () => void;
};

export function useToolExecution(): UseToolExecutionReturn {
  const [isExecuting, setIsExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState<ExecutionResult | null>(null);
  const [executionError, setExecutionError] = useState<string | null>(null);
  const [executionHistory, setExecutionHistory] = useState<ExecutionHistoryEntry[]>([]);
  const abortControllerRef = useRef<AbortController | null>(null);
  const executeTool = useCallback(async (toolId: string, input: Record<string, unknown>): Promise<ExecutionResult | null> => {
    if (abortControllerRef.current) abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();
    const { historyEntry, startedAt, historyId } = createExecutionEntry(toolId, input);
    setExecutionHistory((prev) => [historyEntry, ...prev]);
    setIsExecuting(true);
    setExecutionError(null);
    setExecutionResult(null);
    try {
      return await runToolExecution({ toolId, input, signal: abortControllerRef.current.signal, startedAt, historyId, setExecutionError, setExecutionResult, setExecutionHistory });
    } finally {
      setIsExecuting(false);
      abortControllerRef.current = null;
    }
  }, []);
  const getExecutionHistory = useCallback((toolId?: string): ExecutionHistoryEntry[] => {
    if (!toolId) return executionHistory;
    return executionHistory.filter((entry) => entry.toolId === toolId);
  }, [executionHistory]);
  const clearExecution = useCallback(() => {
    setExecutionResult(null);
    setExecutionError(null);
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      setIsExecuting(false);
    }
  }, []);
  const clearHistory = useCallback(() => {
    setExecutionHistory([]);
  }, []);
  return { executeTool, isExecuting, executionResult, executionError, executionHistory, getExecutionHistory, clearExecution, clearHistory };
}

export default useToolExecution;
