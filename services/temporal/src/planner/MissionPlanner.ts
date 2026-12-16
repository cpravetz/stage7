import { Plan } from '@stage7/shared';
import { MissionPlannerFacade } from './modules/MissionPlannerFacade';
import type { PlannerCompletion } from './modules/brainCaller';
import type { PlannerProgressReporter } from './modules/plannerProgress';

export { generateValidPlan } from './modules/planGenerator';
export { applyDeterministicFixes } from './modules/deterministicFixes';
export { validate } from './modules/validation';
export { LocusFailureTracker } from './modules/plannerProgress';
export { missionTaskActionIssues, missionTaskDependencyIssues } from './modules/toolAnalysis';
export {
  PLANNER_SYSTEM_PROMPT,
  PLANNER_REMEDIATION_SYSTEM_PROMPT,
  PLANNER_EXECUTION_POLICY,
} from './modules/systemPrompts';
export { isHumanAgentRole } from './plannerValidation';
export type { PlannerLocus, PlannerIssue } from './modules/plannerTypes';
export type { PlannerProgress, PlannerProgressReporter } from './modules/plannerProgress';
export type {
  PlannerCompletionRequest,
  PlannerCompletion,
  PlannerValidationReporter,
} from './modules/brainCaller';
export { MissionPlannerFacade } from './modules/MissionPlannerFacade';

/**
 * Backward-compatible thin wrapper around MissionPlannerFacade.
 */
export class MissionPlanner {
  private readonly facade: MissionPlannerFacade;

  constructor(complete: PlannerCompletion) {
    this.facade = new MissionPlannerFacade(complete);
  }

  async generatePlan(
    prompt: string,
    context?: Record<string, unknown>,
    missionId?: string,
    reportProgress?: PlannerProgressReporter,
  ): Promise<Plan> {
    return this.facade.generatePlan(prompt, context, missionId, reportProgress);
  }
}
