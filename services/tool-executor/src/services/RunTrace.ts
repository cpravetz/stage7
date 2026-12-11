/**
 * executionId-correlated run tracing (OD-35 D8).
 *
 * One writer, one id. Every phase of a run — a scheduler tick, a dispatch
 * fan-out, a code execution with its retries, an approval transition — appends
 * a trace entry keyed by the executionId, including the entries that are easy
 * to lose precisely because nothing failed: why a trigger was suppressed, why
 * a dispatch was skipped, why a scheduled run went stale.
 *
 * The writer is best-effort by contract, like EventLog: tracing must never be
 * able to fail a run that already changed data. Entries are kept in process
 * memory for cheap reads and appended to a local JSONL file for a post-mortem
 * that outlives the process; reads prefer memory, fall back to the file.
 */

import fs from 'fs';
import path from 'path';
import logger from '../utils/logger';

export type RunTracePhase = 'schedule' | 'dispatch' | 'execute' | 'approval';

export interface RunTraceEntry {
  /** The run everything in this entry belongs to. */
  executionId: string;
  at: string;
  phase: RunTracePhase;
  /** What happened, e.g. `event.suppressed`, `schedule.skipped`, `run.completed`. */
  event: string;
  /** Why, for the entries that exist because something did NOT happen. */
  reason?: string;
  detail?: Record<string, unknown>;
}

const DEFAULT_DIR = '/tmp/stage7-run-trace';

function traceDir(): string {
  return process.env.RUN_TRACE_DIR || DEFAULT_DIR;
}

function traceFile(executionId: string): string {
  return path.join(traceDir(), `${encodeURIComponent(executionId)}.jsonl`);
}

/** In-process entries, so a read right after a write never depends on the disk. */
const memory: Map<string, RunTraceEntry[]> = new Map();

function sanitizeExecutionId(executionId: string): string {
  return typeof executionId === 'string' ? executionId.slice(0, 200) : '';
}

/** Append one entry. Never throws: a trace write failure is logged, not raised. */
export function recordRunTrace(entry: Omit<RunTraceEntry, 'at'> & { at?: string }): void {
  const executionId = sanitizeExecutionId(entry.executionId);
  if (!executionId) return;
  const full: RunTraceEntry = { ...entry, executionId, at: entry.at ?? new Date().toISOString() };

  const entries = memory.get(executionId) ?? [];
  entries.push(full);
  memory.set(executionId, entries);

  try {
    fs.mkdirSync(traceDir(), { recursive: true });
    fs.appendFileSync(traceFile(executionId), JSON.stringify(full) + '\n', 'utf8');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), executionId },
      'Run trace append failed; continuing without it',
    );
  }
}

/**
 * The trace for one run. Memory first (cheap, always current for this process),
 * file as fallback for a run another process — or a restart — left behind.
 */
export function runTraceFor(executionId: string): RunTraceEntry[] {
  const id = sanitizeExecutionId(executionId);
  if (!id) return [];
  const inMemory = memory.get(id);
  if (inMemory && inMemory.length > 0) return [...inMemory];
  try {
    const raw = fs.readFileSync(traceFile(id), 'utf8');
    return raw
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as RunTraceEntry);
  } catch {
    return [];
  }
}
