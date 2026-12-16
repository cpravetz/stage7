import { Plan } from '@stage7/shared';
import { generateValidPlan } from './planGenerator';
import type { PlannerCompletion } from './brainCaller';
import type { PlannerProgressReporter } from './plannerProgress';

export class MissionPlannerFacade {
  constructor(private readonly complete: PlannerCompletion) {}

  async generatePlan(
    prompt: string,
    context?: Record<string, unknown>,
    missionId?: string,
    reportProgress?: PlannerProgressReporter,
  ): Promise<Plan> {
    return generateValidPlan(prompt, context, missionId, this.complete, undefined, reportProgress);
  }
}
