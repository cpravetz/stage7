import fs from 'fs';
import path from 'path';
import { STORE_WRITE_LOG, LOOP_MARKER } from '../../adk/events';
import type { StoreWrite } from '../../adk/events';
import type { CodeExecutionResult, LoopMarker } from './types';

export function cleanupAndResolve(
  resolve: (value: CodeExecutionResult) => void,
  sandboxDir: string,
  scriptPath: string,
  startTime: number,
  result: CodeExecutionResult,
): void {
  try {
    // Read the sidecar before cleanup: it is the only record of what the run wrote,
    // and it lives in the directory about to be deleted. Failed runs keep their
    // write records too (OD-25 D4): the entries carry their own `ok`/`error`
    // outcome, so the caller sees which writes landed and which did not — a
    // failed run's writes used to vanish here, and with them the evidence that
    // the silent loss ever happened.
    const writes = readWriteLog(sandboxDir);
    if (writes) {
      result.storeWrites = writes;
    }
    const loop = readLoopMarker(sandboxDir);
    if (loop) {
      result.loop = loop;
    }
    if (fs.existsSync(scriptPath)) {
      fs.unlinkSync(scriptPath);
    }
    if (fs.existsSync(sandboxDir)) {
      const entries = fs.readdirSync(sandboxDir);
      for (const entry of entries) {
        try {
          fs.unlinkSync(`${sandboxDir}/${entry}`);
        } catch {
          // Individual sandbox entries may already be gone.
        }
      }
      fs.rmdirSync(sandboxDir);
    }
  } catch {
    // Cleanup is best-effort; still return the execution result.
  }
  resolve(result);
}

/**
 * The store writes the Skill process recorded, or undefined if it recorded none.
 *
 * Tolerant by design: the sidecar is a best-effort channel, so a missing, truncated
 * or malformed log yields undefined rather than failing a run that otherwise
 * succeeded and, more importantly, rather than inventing writes that did not happen.
 */
function readWriteLog(sandboxDir: string): StoreWrite[] | undefined {
  try {
    const filePath = path.join(sandboxDir, STORE_WRITE_LOG);
    if (!fs.existsSync(filePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return undefined;
    const writes = parsed.filter(
      (entry): entry is StoreWrite =>
        !!entry && typeof entry.key === 'string' && typeof entry.operation === 'string',
    );
    return writes.length > 0 ? writes : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The loop marker the sandbox recorded, if it recorded one (§8.5).
 *
 * Written to a sidecar for the same reason as the write log: the sandbox env is
 * cleared and its directory is deleted as soon as the process closes.
 */
function readLoopMarker(sandboxDir: string): LoopMarker | undefined {
  try {
    const filePath = path.join(sandboxDir, LOOP_MARKER);
    if (!fs.existsSync(filePath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return undefined;
    const origin = typeof parsed.origin === 'string' ? parsed.origin : '';
    const depth = Number.isFinite(parsed.depth) ? Number(parsed.depth) : 0;
    const maxDepth = Number.isFinite(parsed.maxDepth) ? Number(parsed.maxDepth) : 3;
    if (!origin) return undefined;
    return { origin, depth, maxDepth };
  } catch {
    return undefined;
  }
}
