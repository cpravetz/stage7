/**
 * The Haux proposal record store.
 *
 * One writer, one id: every run's ActionProposal lands here, keyed by the
 * executionId, in its own store — deliberately NOT the Skill EventLog,
 * whose `recent()` surface is the business-event stream tests and clients
 * already count on. A Haux record is governance metadata; mixing it into
 * the business log would make every consumer of that log count a second
 * event per run.
 *
 * The idiom is RunTrace's (OD-35 D8): in-process memory for cheap reads,
 * a local JSONL file for a post-mortem that outlives the process,
 * best-effort by contract — a record write failure is logged, never
 * raised, because a run that already changed data must not be reported
 * as failed — or delayed — by its governance record.
 */

import fs from 'fs';
import path from 'path';
import logger from '../utils/logger';
import type { ActionProposal } from './vendored/protocol/index';

const DEFAULT_DIR = '/tmp/stage7-haux-proposals';

function storeDir(): string {
  return process.env.HAUX_PROPOSALS_DIR || DEFAULT_DIR;
}

function storeFile(executionId: string): string {
  return path.join(storeDir(), `${encodeURIComponent(executionId)}.jsonl`);
}

/** In-process records, so a read right after a write never depends on the disk. */
const memory: Map<string, HauxProposalRecord[]> = new Map();

/** One stored record: the proposal plus the run ids it belongs to. */
export interface HauxProposalRecord {
  executionId: string;
  recordedAt: string;
  proposal: ActionProposal;
}

function sanitizeExecutionId(executionId: string): string {
  return typeof executionId === 'string' ? executionId.slice(0, 200) : '';
}

/** Append one record. Never throws: a record write failure is logged, not raised. */
export function storeHauxProposal(record: HauxProposalRecord): void {
  const executionId = sanitizeExecutionId(record.executionId);
  if (!executionId) return;
  const entries = memory.get(executionId) ?? [];
  entries.push(record);
  memory.set(executionId, entries);
  try {
    fs.mkdirSync(storeDir(), { recursive: true });
    fs.appendFileSync(storeFile(executionId), `${JSON.stringify(record)}\n`, 'utf8');
  } catch (err) {
    logger.warn(
      { executionId, proposalId: record.proposal.proposalId, err: err instanceof Error ? err.message : String(err) },
      'Haux proposal file write failed',
    );
  }
}

/** The records for one run, newest last. Memory first; the file is the post-mortem. */
export function hauxProposalsFor(executionId: string): HauxProposalRecord[] {
  return memory.get(sanitizeExecutionId(executionId)) ?? [];
}

/** Clear the in-process records — tests only; production never calls this. */
export function resetHauxProposals(): void {
  memory.clear();
}
