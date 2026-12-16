import { logger } from '@stage7/shared';
import {
  MAX_COMPLETION_VERIFICATION_RETRIES,
  MAX_MISSION_RECOVERY_ROUNDS_SAFETY,
  MAX_NO_PROGRESS_RECOVERY_ATTEMPTS,
  MissionPhaseOutput,
  hasEvidenceRecoveryProgress,
} from '../../types/workflow';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionRecovery } from './MissionRecovery';
import {
  buildIncrementalGuidance,
  buildNoProgressGuidance,
  computeCompletionSignature,
  computeTargetedExpectedArtifacts,
  findMissingInputSource,
  findRecoveryPhase,
  targetTaskIdsFor,
} from './gap-analysis';
import { rerunMissingInputSourceTask } from './source-rerun';
import { executeRecoveryTaskRound } from './recovery-execution';

export async function recoverMissionImpl(self: MissionRecovery,
    ctx: MissionContext,
    state: MissionRunState,
  ): Promise<any> {
    const agentRuntime = self.agentRuntime;
    const plan = state.plan!;
    let lastCompletionSignature: string | undefined;
    let completionNoProgress = 0;
    let completionVerified = false;
    let completionGaps: string[] = [];
    let reviewReason = '';
    let lastRecoveryIssue = '';
    let recoveryIndex = 0;
    /** Artifacts still missing after the previous recovery round (drives incremental retries). */
    let pendingArtifactNames: string[] = [];
    /** Per-artifact attempt counter, so each round retries that artifact differently. */
    const artifactAttempts = new Map<string, number>();
    let completionVerificationRetries = 0;
    let completionVerificationFailed = false;
    const sourceTaskRerunCounts = new Map<string, number>();
    while (true) {
      if (state.uncertainActionIssue) {
        completionGaps = [state.uncertainActionIssue];
        reviewReason = 'An action outcome is uncertain and must be reconciled before retrying.';
        lastRecoveryIssue = state.uncertainActionIssue;
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }
      recoveryIndex += 1;
      const completionReview = await self.evaluateMissionCompletion(ctx, plan, state.outputs);
      if (completionReview.satisfied) {
        completionVerified = true;
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }

      // A verification failure means the reviewer could not produce a valid
      // verdict (e.g. malformed output after its own retries) — not that the
      // mission is incomplete. This is recoverable: retry the review with a
      // fresh routing session instead of spawning a futile recovery task or
      // aborting the mission.
      if (completionReview.verificationFailed) {
        completionVerificationFailed = true;
        if (completionVerificationRetries < MAX_COMPLETION_VERIFICATION_RETRIES) {
          completionVerificationRetries += 1;
          logger.warn(
            { missionId: ctx.missionId, attempt: completionVerificationRetries, gaps: completionReview.gaps },
            'Mission completion review could not produce a valid verdict; retrying the review',
          );
          await new Promise((resolve) => setTimeout(resolve, 1_000 * completionVerificationRetries));
          continue;
        }
        completionGaps = completionReview.gaps.length
          ? completionReview.gaps
          : ['Mission completion could not be automatically verified.'];
        reviewReason = 'Mission completion could not be automatically verified after repeated review attempts; it needs review rather than being marked incomplete.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `Mission completion could not be automatically verified after ${MAX_COMPLETION_VERIFICATION_RETRIES + 1} review attempts: ${completionGaps.join('; ')}. The mission needs review rather than being marked incomplete.`,
          text: 'Mission needs review: completion could not be automatically verified.',
          data: { decision: 'mission_needs_review', gaps: completionGaps, reason: 'completion_verification_failed' },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }

      const gaps = completionReview.gaps.length
        ? completionReview.gaps
        : ['Mission completion has not been verified from the recorded task evidence.'];
      completionGaps = gaps;
      // A missing input or incomplete source task means the earlier task did
      // not actually succeed. Data/state problems are not mission failures:
      // retry the source task itself with a different prompt before creating a
      // separate recovery task that lacks the missing input.
      const missingInputSource = findMissingInputSource(plan, gaps, sourceTaskRerunCounts);
      if (missingInputSource) {
        lastRecoveryIssue = await rerunMissingInputSourceTask(
          self, ctx, state, plan, missingInputSource, gaps, sourceTaskRerunCounts, lastRecoveryIssue,
        );
        continue;
      }

      if (recoveryIndex > MAX_MISSION_RECOVERY_ROUNDS_SAFETY) {
        reviewReason = 'Automatic recovery reached its safety limit.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `Mission completion recovery reached its safety limit with unresolved gaps: ${gaps.join('; ')}. The mission needs review.`,
          text: 'Mission needs review: recovery reached its safety limit.',
          data: { decision: 'mission_needs_review', gaps, reason: 'recovery_safety_ceiling' },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }

      const completionSignature = computeCompletionSignature(state, plan, gaps);
      const madeProgress = hasEvidenceRecoveryProgress(lastCompletionSignature, completionSignature);
      lastCompletionSignature = completionSignature;
      completionNoProgress = madeProgress ? 0 : completionNoProgress + 1;
      const recoveryPhase = findRecoveryPhase(plan, gaps);
      if (!recoveryPhase) {
        reviewReason = 'No phase is available to address the remaining issues.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `No phase is available to address the unmet requirements (${gaps.join('; ')}). The mission needs review.`,
          text: 'Mission needs review: no recovery phase is available.',
          data: { decision: 'mission_needs_review', gaps, reason: 'no_recovery_phase' },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }
      let phaseOutput = (state.outputs.phases as MissionPhaseOutput[])
        .find((candidate) => candidate.phaseId === recoveryPhase.id);
      if (!phaseOutput) {
        phaseOutput = { phaseId: recoveryPhase.id, name: recoveryPhase.name, status: 'completed', tasks: [] };
        (state.outputs.phases as MissionPhaseOutput[]).push(phaseOutput);
      }
      // Task 7 linkage: identify original unmet requirements (planned tasks referenced by gaps)
      // so recovery work/evidence is credited against the original requirement.
      const targetTaskIds = targetTaskIdsFor(recoveryPhase, gaps);

      if (completionNoProgress >= MAX_NO_PROGRESS_RECOVERY_ATTEMPTS) {
        reviewReason = 'Automatic recovery could not resolve the issues after several approaches.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `Mission completion recovery has not resolved the gaps after ${MAX_NO_PROGRESS_RECOVERY_ATTEMPTS} attempts: ${gaps.join('; ')}. The mission needs review.`,
          text: 'Mission needs review: recovery has not resolved the remaining gaps.',
          data: { decision: 'mission_needs_review', gaps, reason: 'no_progress_ceiling', completionNoProgress },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }

      const noProgressGuidance = buildNoProgressGuidance(madeProgress, lastRecoveryIssue);

      // Incremental recovery: retry only the artifacts still missing, each with the next
      // strategy in its escalation, instead of re-asking for the whole deliverable set.
      const incrementalGuidanceResult = buildIncrementalGuidance(gaps, pendingArtifactNames, artifactAttempts);
      pendingArtifactNames = incrementalGuidanceResult.pendingArtifactNames;
      const incrementalGuidance = incrementalGuidanceResult.incrementalGuidance;

      const expectedArtifacts = computeTargetedExpectedArtifacts(recoveryPhase, phaseOutput, targetTaskIds, gaps);

      const outcome = await executeRecoveryTaskRound({
        self, ctx, state, plan, gaps, recoveryPhase, phaseOutput, targetTaskIds, expectedArtifacts,
        incrementalGuidance, noProgressGuidance, recoveryIndex, pendingArtifactNames, artifactAttempts,
        lastRecoveryIssue, completionVerified, completionVerificationFailed,
      });
      pendingArtifactNames = outcome.pendingArtifactNames;
      lastRecoveryIssue = outcome.lastRecoveryIssue;
      if (outcome.kind === 'blocked') return outcome.result;
    }
    throw new Error('Mission recovery loop exited unexpectedly');
  }
