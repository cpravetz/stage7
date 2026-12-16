import type { Dispatch, SetStateAction } from 'react';
import { withAuthHeaders } from '../../../utils/api';
import type { ExecutionHistoryEntry, ExecutionResult } from './useToolExecution';

type SetHistory = Dispatch<SetStateAction<ExecutionHistoryEntry[]>>;
type SetResult = Dispatch<SetStateAction<ExecutionResult | null>>;
type SetError = Dispatch<SetStateAction<string | null>>;

export interface CreatedExecutionEntry {
  historyEntry: ExecutionHistoryEntry;
  startedAt: string;
  historyId: string;
}

export function createExecutionEntry(
  toolId: string,
  input: Record<string, unknown>,
): CreatedExecutionEntry {
  const startedAt = new Date().toISOString();
  const historyId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  return {
    historyEntry: { id: historyId, toolId, input, result: null, error: null, startedAt },
    startedAt,
    historyId,
  };
}

function getTiming(startedAt: string): { completedAt: string; durationMs: number } {
  const completedAt = new Date().toISOString();
  return { completedAt, durationMs: Date.parse(completedAt) - Date.parse(startedAt) };
}

export function updateHistoryEntry(
  setHistory: SetHistory,
  historyId: string,
  patch: Partial<ExecutionHistoryEntry>,
): void {
  setHistory((prev) => prev.map((entry) => (entry.id === historyId ? { ...entry, ...patch } : entry)));
}

interface FailExecutionArgs {
  historyId: string;
  startedAt: string;
  errorMessage: string;
  timing?: { completedAt: string; durationMs: number };
  setExecutionError: SetError;
  setExecutionHistory: SetHistory;
}

export function failExecution(args: FailExecutionArgs): void {
  args.setExecutionError(args.errorMessage);
  const { completedAt, durationMs } = args.timing ?? getTiming(args.startedAt);
  updateHistoryEntry(args.setExecutionHistory, args.historyId, {
    error: args.errorMessage,
    completedAt,
    durationMs,
  });
}

export function missingCredentialsMessage(result: ExecutionResult): string {
  const missing = result.request?.missingCredentials || [];
  const labels = missing.map((cred) => cred.label || cred.key);
  return labels.length > 0
    ? `Missing tool credentials: ${labels.join(', ')}. Configure the listed Vault or environment sources; credentials are not tool inputs.`
    : result.error || 'Required tool credentials are not configured.';
}

interface PostExecutionResult {
  response: Response;
  result: ExecutionResult;
}

export async function postExecution(
  toolId: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<PostExecutionResult> {
  const response = await fetch(`/api/tool-executor/tools/${encodeURIComponent(toolId)}/execute`, withAuthHeaders({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
    signal,
  }));
  const result = (await response.json()) as ExecutionResult;
  return { response, result };
}

interface HandleExecutionResponseArgs {
  response: Response;
  result: ExecutionResult;
  historyId: string;
  startedAt: string;
  setExecutionError: SetError;
  setExecutionResult: SetResult;
  setExecutionHistory: SetHistory;
}

export function handleExecutionResponse(args: HandleExecutionResponseArgs): ExecutionResult | null {
  const { completedAt, durationMs } = getTiming(args.startedAt);
  if (args.response.status === 428) {
    failExecution({ ...args, errorMessage: missingCredentialsMessage(args.result), timing: { completedAt, durationMs } });
    return null;
  }
  if (!args.response.ok) {
    failExecution({ ...args, errorMessage: args.result.error || `API error: ${args.response.status} ${args.response.statusText}`, timing: { completedAt, durationMs } });
    return null;
  }
  args.setExecutionResult(args.result);
  updateHistoryEntry(args.setExecutionHistory, args.historyId, { result: args.result, completedAt, durationMs });
  return args.result;
}

interface RunToolExecutionArgs {
  toolId: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
  startedAt: string;
  historyId: string;
  setExecutionError: SetError;
  setExecutionResult: SetResult;
  setExecutionHistory: SetHistory;
}

export async function runToolExecution(args: RunToolExecutionArgs): Promise<ExecutionResult | null> {
  try {
    const { response, result } = await postExecution(args.toolId, args.input, args.signal);
    return handleExecutionResponse({ ...args, response, result });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return null;
    failExecution({ ...args, errorMessage: err instanceof Error ? err.message : 'Execution failed' });
    return null;
  }
}
