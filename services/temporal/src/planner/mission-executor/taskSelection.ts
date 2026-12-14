import { Phase, Plan, Task } from '@stage7/shared';
import { isFatalServiceError } from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionExecutor } from '../MissionExecutor';
import { missionPromptWithMessages } from './helpers';

export async function selectNextReadyTask(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  plan: Plan,
  phase: Phase,
  completedInPhase: Set<string>,
  readyTasks: Task[],
  completedTaskIds: string[],
): Promise<Task | undefined> {
  const agentRuntime = host.agentRuntime;
  let task: Task | undefined;
  if (state.pendingInteraction?.phaseId === phase.id) {
    task = readyTasks.find((candidate) => candidate.id === state.pendingInteraction?.taskId);
    if (!task) {
      // The interrupted task is not yet dependency-ready. The Mission
      // Director decides to run another ready task first; emit a single
      // consolidated monologue for this scheduling decision.
      if (readyTasks.length === 1) {
        task = readyTasks[0]!;
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          phaseId: phase.id,
          thought: `The interrupted task "${state.pendingInteraction?.taskId}" is waiting on prerequisites. Only one task is dependency-ready: "${task.id}" (${task.title}). I am selecting it to make progress while the interrupted task becomes ready.`,
          text: `Interrupted task not ready; selecting sole ready task "${task.title}".`,
          data: { interruptedTaskId: state.pendingInteraction?.taskId, selectedTaskId: task.id, selectedTaskTitle: task.title, reason: 'interrupted_not_ready_sole_task' },
        });
      } else {
        try {
          task = await agentRuntime.selectNextTask(
            missionPromptWithMessages(ctx),
            plan,
            phase,
            completedTaskIds,
            [...state.completedTaskSummaries.values()].slice(-10),
          );
          // selectNextTask emits its own monologue; no additional trace needed here
        } catch (err) {
          if (isFatalServiceError(err)) throw err;
          // Director owns the fallback decision with visible reasoning.
          const fallback = readyTasks.find((candidate) => !completedInPhase.has(candidate.id));
          if (!fallback) throw err;
          await agentRuntime.emitMonologue({
            agentRole: 'mission-director',
            phaseId: phase.id,
            thought: `The interrupted task "${state.pendingInteraction?.taskId}" is waiting on prerequisites. Task selection failed: ${err instanceof Error ? err.message : String(err)}. I am falling back to the first dependency-ready task "${fallback.id}" (${fallback.title}) to avoid stalling the phase.`,
            text: `Task selection failed; falling back to "${fallback.title}".`,
            data: { interruptedTaskId: state.pendingInteraction?.taskId, selectedTaskId: fallback.id, selectedTaskTitle: fallback.title, reason: 'selector_failure_fallback', error: err instanceof Error ? err.message : String(err) },
          });
          task = fallback;
        }
      }
    }
  } else {
    if (readyTasks.length === 1) {
      task = readyTasks[0]!;
      // Single ready task: emit a concise selection monologue (selectNextTask
      // would also emit one, but we avoid the round-trip for the trivial case).
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: phase.id,
        thought: `Only one task is dependency-ready in phase "${phase.name}": "${task.id}" (${task.title}). Selecting it to keep the phase moving.`,
        text: `Selecting sole ready task "${task.title}".`,
        data: { selectedTaskId: task.id, selectedTaskTitle: task.title, reason: 'sole_ready_task' },
      });
    } else {
      try {
        task = await agentRuntime.selectNextTask(
          missionPromptWithMessages(ctx),
          plan,
          phase,
          completedTaskIds,
          [...state.completedTaskSummaries.values()].slice(-10),
        );
        // selectNextTask emits its own monologue; no additional trace needed here
      } catch (err) {
        if (isFatalServiceError(err)) throw err;
        // Director owns the fallback decision with visible reasoning.
        const fallback = readyTasks.find((candidate) => !completedInPhase.has(candidate.id));
        if (!fallback) throw err;
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          phaseId: phase.id,
          thought: `Task selection failed: ${err instanceof Error ? err.message : String(err)}. I could not get a reasoned selection from the director selector, so I am falling back to the first dependency-ready task "${fallback.id}" (${fallback.title}) to avoid stalling the phase.`,
          text: `Task selection failed; falling back to "${fallback.title}".`,
          data: { selectedTaskId: fallback.id, selectedTaskTitle: fallback.title, reason: 'selector_failure_fallback', error: err instanceof Error ? err.message : String(err) },
        });
        task = fallback;
      }
    }
  }
  return task;
}
