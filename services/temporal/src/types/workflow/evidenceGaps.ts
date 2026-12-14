import {
  MissionArtifact,
  Plan,
  Task,
  describeRequiredAction,
  receiptMatchesRequiredAction,
  sanitizeAgentMessage,
  type ActionReceiptLike,
  type RequiredActionLike,
} from '@stage7/shared';
import {
  NON_ACTION_RECEIPT_TOOL_IDS,
  isActionReceiptLike,
  receiptChannelAlignsWithTask,
  receiptHasSpecificExternalBinding,
  receiptsFromArtifact,
} from './receipts';
import type { MissionPhaseEvidence } from './taskSummary';

function substantiveArtifactContent(artifact: MissionArtifact): boolean {
  if (artifact.url && artifact.url.trim()) return true;
  if (artifact.data !== undefined) return true;
  if (typeof artifact.content !== 'string') return false;
  const content = artifact.content.trim();
  if (!content) return false;
  const cleaned = content
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^#{1,6}\s.*$/gm, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*>.*$/gm, '')
    .replace(/^\s*```(?:[a-z]*)?\s*$/gm, '')
    .trim();
  if (!cleaned) return false;
  if (/^(?:todo|tbd|placeholder|lorem ipsum|coming soon|under construction)$/i.test(cleaned)) return false;
  if (/^\s*(?:\*\*)?Blocker(?:\*\*)?\s*:/i.test(cleaned)) return false;
  if (/^\s*(?:Execution outcome|Artifact status)\b.{0,120}\b(?:blocked|failed|not created)\b/i.test(cleaned)) return false;
  return true;
}

export function phaseRequirementEvidenceGaps(
  plan: Plan,
  phaseId: string,
  phaseOutput: MissionPhaseEvidence,
): string[] {
  const phase = plan.phases.find((candidate) => candidate.id === phaseId);
  if (!phase) return [`Phase ${phaseId} is missing from the plan.`];
  const requiredTasks = phase.tasks.filter((task) =>
    task.requiresExternalAction
    || (task.requiredActions || []).length > 0
    || (task.expectedArtifacts || []).some((name) => name.toLocaleLowerCase() !== 'system-action-receipts.json'),
  );
  if (requiredTasks.length === 0) return [];
  return missionExecutionEvidenceGaps(
    { ...plan, phases: [phase] },
    [{ ...phaseOutput, status: 'completed' }],
  ).filter((gap) => requiredTasks.some((task) => gap.includes(`(${task.id})`)));
}

/**
 * A task's outcome can be recorded on the planned task itself (the persisted
 * plan is updated as tasks run). When the caller's execution result is missing
 * an entry but the plan records that the task finished, that recorded outcome
 * IS the execution result — losing the in-memory copy is a data/state problem,
 * not evidence that the task never ran.
 */
function plannedTaskOutcome(plannedTask: Task): { taskId: string; status: string; artifacts: MissionArtifact[]; output?: string } | undefined {
  const status = String(plannedTask.status || '');
  if (!status || status === 'pending' || status === 'in_progress') return undefined;
  return {
    taskId: plannedTask.id,
    status,
    artifacts: plannedTask.artifacts || [],
    output: plannedTask.output,
  };
}

/**
 * Task outputs are prose for a person. A structured payload (tool manifest,
 * plan, receipt dump) is internal transport and must never be shown, or used,
 * as a failure explanation.
 */
function readableTaskDetail(output?: string): string {
  if (!output) return '';
  const readable = sanitizeAgentMessage(output, '').text.trim();
  if (/^\s*[{[]/.test(readable) || /"action"\s*:|"toolId"\s*:|"params"\s*:/i.test(readable)) {
    return 'The attempt returned internal or structured data instead of a usable result.';
  }
  return readable.length > 500 ? `${readable.slice(0, 497)}...` : readable;
}

/**
 * Binding-aware, recovery-aware evidence gaps (Task 6/7).
 * - Planned task statuses are checked per task (no sibling success masking).
 * - Required/external actions: satisfied by an authoritative matching receipt produced
 *   by the task itself OR by any recovery/amendment/completed task whose evidence
 *   satisfies the same binding-specific requirement (links recovery to original unmet requirement).
 * - Deliverables: phase-pooled, plus global fallback for recovery-produced artifacts.
 * - Authoritative binding checks are preserved (op/recipient/message/provider; comms strict).
 */
export function missionExecutionEvidenceGaps(plan: Plan, phases: MissionPhaseEvidence[]): string[] {
  const gaps: string[] = [];
  const phaseById = new Map(phases.map((phase) => [phase.phaseId, phase]));
  const plannedPhaseIds = new Set(plan.phases.map((phase) => phase.id));
  for (const phase of phases) {
    if (!plannedPhaseIds.has(phase.phaseId)) {
      gaps.push(`Execution returned unplanned phase "${phase.phaseId}".`);
    }
  }

  // Global pools for recovery linkage (Task 7): evidence from any task can satisfy a
  // binding-specific requirement of an incomplete original task.
  const globalReceipts: ActionReceiptLike[] = phases.flatMap((phase) =>
    phase.tasks.flatMap((task) =>
      receiptsFromArtifact((task.artifacts || []).find((a) => a.name.toLocaleLowerCase() === 'system-action-receipts.json')),
    ),
  );
  const globalArtifacts: MissionArtifact[] = phases.flatMap((phase) =>
    phase.tasks.flatMap((task) => task.artifacts || []),
  );

  for (const plannedPhase of plan.phases) {
    const phase = phaseById.get(plannedPhase.id);
    if (!phase) {
      gaps.push(`Phase "${plannedPhase.name}" (${plannedPhase.id}) has no execution result.`);
      continue;
    }
    // The phase "not completed" gap is only reported when the phase has at least one
    // unresolved task. A phase whose requirements are all satisfied - including by
    // recovery evidence produced for an incomplete original task (Task 7) - is treated
    // as resolved even if its persisted status is still in_progress.
    let phaseHadTaskGap = false;

    const tasksById = new Map(phase.tasks.map((task) => [task.taskId, task]));
    const plannedTaskIds = new Set(plannedPhase.tasks.map((task) => task.id));
    for (const task of phase.tasks) {
      if (!plannedTaskIds.has(task.taskId)) {
        gaps.push(`Phase "${plannedPhase.name}" returned unplanned task "${task.taskId}".`);
      }
    }
    let hasLaterCompletedRecovery = false;
    const laterCompletedRecovery = new Set<string>();
    for (const candidate of [...plannedPhase.tasks].reverse()) {
      if (hasLaterCompletedRecovery) laterCompletedRecovery.add(candidate.id);
      if (/-mission-recovery-\d+/i.test(candidate.id) && tasksById.get(candidate.id)?.status === 'completed') {
        hasLaterCompletedRecovery = true;
      }
    }
    for (const plannedTask of plannedPhase.tasks) {
      const task = tasksById.get(plannedTask.id) ?? plannedTaskOutcome(plannedTask);
      const supersededAmendment = /-amendment-\d+/i.test(plannedTask.id)
        && plannedPhase.tasks.some((candidate) =>
          /-mission-recovery-\d+/i.test(candidate.id)
          && tasksById.get(candidate.id)?.status === 'completed'
          && candidate.systemPrompt.includes(plannedTask.id)
          && plannedPhase.tasks.indexOf(candidate) > plannedPhase.tasks.indexOf(plannedTask),
        );
      if ((/-mission-recovery-\d+/i.test(plannedTask.id) || supersededAmendment)
        && laterCompletedRecovery.has(plannedTask.id)
        && (task?.status === 'failed' || task?.status === 'incomplete')
        && !plannedTask.requiresExternalAction
        && !(plannedTask.requiredActions || []).length
        && !(plannedTask.expectedArtifacts || []).length) {
        const receiptArtifact = task?.artifacts.find((artifact) =>
          artifact.name.toLocaleLowerCase() === 'system-action-receipts.json',
        );
        let uncertainRecovery = /\b(?:unknown outcome|outcome unknown|outcome uncertain)\b/i.test(task?.output || '');
        if (typeof receiptArtifact?.content === 'string') {
          try {
            const receipts: unknown = JSON.parse(receiptArtifact.content);
            uncertainRecovery ||= !Array.isArray(receipts) || receipts.some((value: unknown) =>
              !isActionReceiptLike(value) || value.outcomeKnown === false || /outcome.?unknown/i.test(value.content || ''),
            );
          } catch {
            uncertainRecovery = true;
          }
        } else if (receiptArtifact) {
          uncertainRecovery = true;
        }
        if (!uncertainRecovery) continue;
      }
      if (!task) {
        const names = (plannedTask.expectedArtifacts || []).filter((name) =>
          name.trim().toLocaleLowerCase() !== 'system-action-receipts.json',
        );
        const recovered = names.length > 0
          && !plannedTask.requiresExternalAction
          && !(plannedTask.requiredActions || []).length
          && names.every((name) =>
            phases.some((evidencePhase) =>
              evidencePhase.tasks.some((evidenceTask) =>
                evidenceTask.status === 'completed'
                && evidenceTask.artifacts.some((artifact) =>
                  artifact.name.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase()
                  && artifact.purpose !== 'execution-outcome'
                  && artifact.status !== 'blocked'
                  && substantiveArtifactContent(artifact),
                ),
              ),
            ),
          );
        if (!recovered) {
          phaseHadTaskGap = true;
          gaps.push(`Task "${plannedTask.title}" (${plannedTask.id}) has no execution result in phase "${plannedPhase.name}".`);
        }
        continue;
      }

      const phaseArtifacts = phase.tasks.flatMap((phaseTask) => phaseTask.artifacts || []);
      const ownReceiptArtifact = (task.artifacts || []).find((artifact) =>
        artifact.name.toLocaleLowerCase() === 'system-action-receipts.json',
      );
      const unreadableOwnReceipt = typeof ownReceiptArtifact?.content === 'string' && (() => {
        try { JSON.parse(ownReceiptArtifact.content); return false; } catch { return true; }
      })();
      const ownReceipts = receiptsFromArtifact(ownReceiptArtifact);

      // Task 7: a later recovery task may have satisfied this original requirement with
      // authoritative evidence. Accept only binding-matching authoritative receipts.
      const crossTaskReceipts = globalReceipts.filter((r) => !ownReceipts.includes(r) && receiptChannelAlignsWithTask(r, plannedTask));
      const evidenceReceipts = [...ownReceipts, ...crossTaskReceipts];

      const requirementGaps: string[] = [];
      if (unreadableOwnReceipt) {
        requirementGaps.push(
          `Task "${plannedTask.title}" (${plannedTask.id}) has an unreadable action-receipt record; required actions cannot be verified.`,
        );
      }

      const availableReceipts = [...evidenceReceipts];
      for (const required of ((plannedTask.requiredActions || []) as RequiredActionLike[]).filter(
        (action) => action.toolId !== '__external_action__',
      )) {
        const receiptIndex = availableReceipts.findIndex((receipt) =>
          receiptMatchesRequiredAction(receipt, required),
        );
        if (receiptIndex >= 0) {
          availableReceipts.splice(receiptIndex, 1);
          continue;
        }

        const toolMatched = evidenceReceipts.filter((receipt) =>
          receipt.toolId === required.toolId || receipt.fallbackForToolId === required.toolId,
        );
        const failed = toolMatched.find((receipt) => receipt.outcome !== required.outcome)
          || evidenceReceipts.find((receipt) => receipt.outcome === 'failure');
        const bindingHint = toolMatched.length > 0 && required.outcome === 'success'
          ? ` A receipt for "${required.toolId}" exists but did not match the required operation/recipient/message binding.`
          : '';
        requirementGaps.push(
          `Task "${plannedTask.title}" (${plannedTask.id}) did not complete the required step "${describeRequiredAction(required)}" with the expected result (${required.outcome}).`
          + bindingHint
          + (failed
            ? ` The step "${failed.toolId}" finished with result ${failed.outcome}${failed.content ? `: ${failed.content.slice(0, 500)}` : '.'}`
            : ` No matching receipt was found. Steps that ran: ${evidenceReceipts.map((receipt) => receipt.toolId).join(', ') || 'none'}.`),
        );
      }

      const externalActionRequired = plannedTask.requiresExternalAction
        || plannedTask.requiredActions?.some((action) => action.toolId === '__external_action__');
      if (externalActionRequired) {
        const requiredExternalActions = ((plannedTask.requiredActions || []) as RequiredActionLike[])
          .filter((action) => action.toolId === '__external_action__' && action.outcome === 'success');
        let externalSatisfied = false;
        // Explicit binding requirements: own task evidence + channel-aligned cross-task receipts
        // are eligible (Task 7 recovery linkage) but only if binding matches. A receipt with
        // no binding fields cannot satisfy an explicit binding requirement via cross-task credit.
        const externalPool = evidenceReceipts;
        if (requiredExternalActions.length > 0) {
          externalSatisfied = requiredExternalActions.every((required) =>
            externalPool.some((receipt) =>
              receipt.outcome === 'success'
              && !NON_ACTION_RECEIPT_TOOL_IDS.has(receipt.toolId)
              && receiptMatchesRequiredAction(receipt, required)
              && receiptHasSpecificExternalBinding(receipt, plannedTask),
            ),
          );
        } else {
          // Generic external action: allow recovery linkage via channel-aligned receipts.
          externalSatisfied = externalPool.some((receipt) =>
            receipt.outcome === 'success'
            && !NON_ACTION_RECEIPT_TOOL_IDS.has(receipt.toolId)
            && receipt.toolId !== '__external_action__'
            && receiptHasSpecificExternalBinding(receipt, plannedTask),
          );
        }
        if (!externalSatisfied) {
          requirementGaps.push(
            `Task "${plannedTask.title}" (${plannedTask.id}) did not complete a verified action outside the system. Looking up tools, creating tools, or handing work off to another agent does not count as completing that action.`
            + ` No matching authoritative action receipt was found. Steps that ran: ${evidenceReceipts.map((receipt) => receipt.toolId).join(', ') || 'none'}.`,
          );
        }
      }

      const normalize = (value: string) => value.trim().toLocaleLowerCase();
      const expectedArtifactsList = Array.isArray((plannedTask as any).expectedArtifacts) ? (plannedTask as any).expectedArtifacts as string[] : [];
      for (const expectedName of expectedArtifactsList) {
        if (normalize(expectedName) === 'system-action-receipts.json') continue;
        const artifact = [...(task.artifacts || []), ...phaseArtifacts, ...globalArtifacts]
          .find((candidate) => normalize(candidate.name) === normalize(expectedName));
        const artifactContent = typeof artifact?.content === 'string' ? artifact.content.trim() : '';
        const isBlocker = artifactContent.length > 0
          && (
            /^\s*(?:\*\*)?Blocker(?:\*\*)?\s*:/i.test(artifactContent)
            || /^\s*(?:Execution outcome|Artifact status)\b.{0,120}\b(?:blocked|failed|not created)\b/i.test(artifactContent)
          );
        const isDeliverable = artifact
          && artifact.purpose !== 'execution-outcome'
          && artifact.status !== 'blocked'
          && !isBlocker
          && substantiveArtifactContent(artifact);
        if (isDeliverable) continue;

        const reason = isBlocker
          ? ` The task reported: ${artifactContent.slice(0, 500)}`
          : artifact?.purpose === 'execution-outcome'
            ? ` The matching record is an execution outcome, not the requested artifact${artifactContent ? `: ${artifactContent.slice(0, 500)}` : '.'}`
            : ' No non-empty deliverable content or file reference was recorded.';
        requirementGaps.push(
          `Task "${plannedTask.title}" (${plannedTask.id}) is missing expected artifact "${expectedName}".${reason}`,
        );
      }

      // Compute whether this task had verifiable requirements that recovery evidence can satisfy.
      const hasVerifiableRequirements = ((plannedTask.requiredActions || []).length > 0)
        || !!(plannedTask.requiresExternalAction || plannedTask.requiredActions?.some((a) => a.toolId === '__external_action__'))
        || ((plannedTask as any).expectedArtifacts || []).some((n: string) => n.toLocaleLowerCase() !== 'system-action-receipts.json');

      if (requirementGaps.length === 0) {
        // Task 7: if binding/deliverable requirements are satisfied (possibly by recovery
        // evidence), credit resolution even when the original task record is incomplete.
        // A completed task with satisfied requirements also passes.
        if (task.status === 'completed' || hasVerifiableRequirements) continue;
      }

      // Not resolved: report status and requirement detail.
      phaseHadTaskGap = true;
      if (task.status !== 'completed') {
        const detail = readableTaskDetail(task.output);
        gaps.push(
          `Task "${plannedTask.title}" (${plannedTask.id}) is ${task.status}, not completed.`
          + (detail ? ` Reason: ${detail}` : ''),
        );
      }
      gaps.push(...requirementGaps);
    }

    if (phase.status !== 'completed' && phaseHadTaskGap) {
      gaps.push(`Phase "${plannedPhase.name}" (${plannedPhase.id}) is ${phase.status}, not completed.`);
    }
  }
  return [...new Set(gaps)];
}
