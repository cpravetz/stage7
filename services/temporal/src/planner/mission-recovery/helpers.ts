import {
  AgentExecutionPolicy,
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  MissionArtifact,
  Plan,
  Phase,
  Task,
  sanitizeAgentMessage,
} from '@stage7/shared';
import { logger } from '@stage7/shared';
import {
  MissionAgentRuntime,
  MISSION_TASK_EXECUTION_POLICY,
  TaskExecutionResult,
} from '../../agent/MissionAgentRuntime';
import { applyRuntimeTaskRequirements } from '../../agent/TaskRequirements';
import { missingExpectedArtifacts } from '../../agent/TaskResultParser';
import {
  CompletedTaskSummary,
  MAX_COMPLETION_VERIFICATION_RETRIES,
  MAX_MISSION_RECOVERY_ROUNDS_SAFETY,
  MAX_NO_PROGRESS_RECOVERY_ATTEMPTS,
  createCompletedTaskSummary,
  gapIsDataOrStateIssue,
  hasEvidenceRecoveryProgress,
  MissionPhaseOutput,
  missionExecutionEvidenceGaps,
  recoveryEvidenceState,
  recoveryProgressSignature,
  recoveryTaskDependencies,
} from '../../types/workflow';
import {
  FAILURE_CODES,
  MissionPersistence,
  extractFailureCode,
  isFatalServiceError,
} from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import {
  MissionExecutor,
  MissionUserInterruptionError,
  agentIdentityForRole,
  missionPromptWithMessages,
} from '../MissionExecutor';

const DELIVERABLE_FILE_FOR_KIND: Record<string, string> = {
  html_file: 'index.html',
  html: 'index.html',
  css_file: 'styles.css',
  css: 'styles.css',
  javascript_file: 'script.js',
  js_file: 'script.js',
  javascript: 'script.js',
};

/** Concrete file an artifact id maps to, so recovery instructions name a real file. */
export function describeDeliverableFile(name: string): string {
  const trimmed = name.trim();
  const alias = DELIVERABLE_FILE_FOR_KIND[trimmed.toLocaleLowerCase()];
  if (alias) return alias;
  return /^[^\s/]+\.[a-z0-9]{1,8}$/i.test(trimmed)
    ? trimmed
    : `${trimmed.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.md`;
}

/** Distinct artifact names quoted in completion gaps, in the order they are reported. */
export function artifactNamesFromGaps(gaps: string[]): string[] {
  return [...new Set(gaps.flatMap((gap) => {
    const matches = gap.match(/"([^"]+\.(?:json|md|txt|csv|ya?ml|html|css|js|ts|tsx|jsx|sql|py|sh))"|"([a-z0-9_-]+_file)"/gi) || [];
    return matches
      .map((match) => match.replace(/"/g, ''))
      .filter((name) => name.toLocaleLowerCase() !== 'system-action-receipts.json');
  }))];
}

/**
 * Recovery for one deliverable escalates its method instead of repeating the same request:
 * attempt 1 returns the section, attempt 2 writes the actual file, attempt 3 produces only
 * the still-missing piece. Instructions for different artifacts are never identical.
 */
export function artifactRecoveryInstruction(name: string, attempt: number, stillMissing: boolean): string {
  const file = describeDeliverableFile(name);
  const step = (Math.max(attempt, 1) - 1) % 3;
  if (step === 1) {
    return `"${name}" — write the complete ${file} file with the file tool ({ "tool": "file_ops", "args": { "operation": "write", "path": "${file}", "content": "<complete file content>" } }) and then confirm the file name and its contents in one line.`;
  }
  if (step === 2) {
    return `"${name}" — in this attempt produce only this deliverable, returning its complete content under the heading exactly ## ${name}.`;
  }
  return `"${name}" (${stillMissing ? 'still missing — produce only this one' : file}) — return its complete content under the heading exactly ## ${name}.`;
}

/**
 * A terminal Brain model-selection failure. `EXHAUSTED` means every eligible model was tried and
 * failed; `RETRY` means the Agent Runtime already exhausted its in-task routing retries. Both must
 * propagate as a mission-cancelling signal rather than being retried here, because there are no
 * further models to route to.
 */
export function isBrainExhaustionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)
    || message.includes(BRAIN_MODEL_SELECTION_RETRY);
}

/**
 * A missing input means the source task did not actually succeed. Before a
 * separate recovery task is created, the source task is retried with a
 * different prompt this many times.
 */
export const MAX_SOURCE_TASK_RERUNS = 2;

export interface MissionRecoveryDeps {
  agentRuntime: MissionAgentRuntime;
  persistence: MissionPersistence;
  executor: MissionExecutor;
  ctx: MissionContext;
  state: MissionRunState;
  /** Mutable plan reference, reassigned by recovery methods. */
  plan: Plan;
  /** Setter invoked whenever the current plan changes. */
  currentPlan: (plan: Plan) => void;
  /** Completed task summaries array reference. */
  completedTaskSummaries: CompletedTaskSummary[];
  broadcast: MissionContext['broadcast'];
  controlCheckpoint: MissionContext['controlCheckpoint'];
  heartbeat: MissionContext['heartbeat'];
}


export const MAX_SOURCE_TASK_RERUNS_EXPORT = MAX_SOURCE_TASK_RERUNS;
