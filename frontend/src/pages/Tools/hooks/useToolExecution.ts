import { useCallback, useRef, useState } from 'react';
import { withAuthHeaders } from '../../../utils/api';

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
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();

    const startedAt = new Date().toISOString();
    const historyId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

    const historyEntry: ExecutionHistoryEntry = {
      id: historyId,
      toolId,
      input,
      result: null,
      error: null,
      startedAt,
    };

    setExecutionHistory((prev) => [historyEntry, ...prev]);
    setIsExecuting(true);
    setExecutionError(null);
    setExecutionResult(null);

    try {
      const response = await fetch(`/api/tool-executor/tools/${encodeURIComponent(toolId)}/execute`, withAuthHeaders({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
        signal: abortControllerRef.current.signal,
      }));

      const result = await response.json() as ExecutionResult;

      const completedAt = new Date().toISOString();
      const durationMs = Date.parse(completedAt) - Date.parse(startedAt);

      if (response.status === 428) {
        const missing = result.request?.missingCredentials || [];
        const labels = missing.map((cred) => cred.label || cred.key);
        const errorMessage = labels.length > 0
          ? `Missing tool credentials: ${labels.join(', ')}. Configure the listed Vault or environment sources; credentials are not tool inputs.`
          : result.error || 'Required tool credentials are not configured.';

        setExecutionError(errorMessage);
        setExecutionHistory((prev) =>
          prev.map((entry) =>
            entry.id === historyId
              ? { ...entry, error: errorMessage, completedAt, durationMs }
              : entry
          )
        );
        return null;
      }

      if (!response.ok) {
        const errorMessage = result.error || `API error: ${response.status} ${response.statusText}`;
        setExecutionError(errorMessage);
        setExecutionHistory((prev) =>
          prev.map((entry) =>
            entry.id === historyId
              ? { ...entry, error: errorMessage, completedAt, durationMs }
              : entry
          )
        );
        return null;
      }

      setExecutionResult(result);
      setExecutionHistory((prev) =>
        prev.map((entry) =>
          entry.id === historyId
            ? { ...entry, result, completedAt, durationMs }
            : entry
        )
      );

      return result;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return null;
      }
      const errorMessage = err instanceof Error ? err.message : 'Execution failed';
      setExecutionError(errorMessage);
      const completedAt = new Date().toISOString();
      const durationMs = Date.parse(completedAt) - Date.parse(startedAt);
      setExecutionHistory((prev) =>
        prev.map((entry) =>
          entry.id === historyId
            ? { ...entry, error: errorMessage, completedAt, durationMs }
            : entry
        )
      );
      return null;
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

  return {
    executeTool,
    isExecuting,
    executionResult,
    executionError,
    executionHistory,
    getExecutionHistory,
    clearExecution,
    clearHistory,
  };
}

export default useToolExecution;
