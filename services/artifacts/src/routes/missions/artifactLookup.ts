import { artifactsService as service } from '../../services/ArtifactsService';

function matchesArtifactId(artifact: unknown, artifactId: string): boolean {
  const a = artifact as any;
  return !!artifact && typeof artifact === 'object' && String(a.id) === artifactId;
}

async function findArtifactInPlan(
  missionId: string,
  artifactId: string,
): Promise<Record<string, unknown> | undefined> {
  const plan = await service.getMissionPlan(missionId);
  if (!plan) return undefined;
  const phases = (plan as any).phases || [];
  for (const phase of phases) {
    for (const artifact of phase.artifacts || []) {
      if (matchesArtifactId(artifact, artifactId)) {
        return { phaseId: phase.id, ...(artifact as Record<string, unknown>) };
      }
    }
    for (const task of phase.tasks || []) {
      let found: Record<string, unknown> | undefined;
      for (const artifact of task.artifacts || []) {
        if (matchesArtifactId(artifact, artifactId)) {
          found = { phaseId: phase.id, taskId: task.id, ...(artifact as Record<string, unknown>) };
          break;
        }
      }
      if (!found) {
        const storedTask = await service.getMissionTask(missionId, task.id);
        for (const artifact of storedTask?.artifacts || []) {
          if (matchesArtifactId(artifact, artifactId)) {
            found = { phaseId: phase.id, taskId: task.id, ...(artifact as Record<string, unknown>) };
            break;
          }
        }
      }
      if (found) return found;
    }
  }
  return undefined;
}

function findArtifactInOutput(
  state: any,
  artifactId: string,
): Record<string, unknown> | undefined {
  const outputAny = state.output as Record<string, unknown> | undefined;
  const phases = (outputAny?.outputs as any)?.phases || [];
  for (const phase of phases) {
    for (const task of phase.tasks || []) {
      for (const artifact of task.artifacts || []) {
        if (matchesArtifactId(artifact, artifactId)) {
          return { phaseId: phase.phaseId, taskId: task.taskId, ...(artifact as Record<string, unknown>) };
        }
      }
    }
  }
  return undefined;
}

export async function findMissionArtifact(
  missionId: string,
  artifactId: string,
  state: any,
): Promise<Record<string, unknown> | undefined> {
  // search in plan
  let found = await findArtifactInPlan(missionId, artifactId);
  if (!found && state) {
    found = findArtifactInOutput(state, artifactId);
  }
  return found;
}

export async function deleteMissionArtifact(missionId: string, artifactId: string): Promise<boolean> {
  const plan = await service.getMissionPlan(missionId);
  if (plan && Array.isArray(plan.artifacts)) {
    const initialLength = plan.artifacts.length;
    plan.artifacts = plan.artifacts.filter((a: any) => String(a.id) !== artifactId);
    if (plan.artifacts.length !== initialLength) {
      await service.saveMissionPlan(missionId, plan);
      return true;
    }
  }

  const phases = (plan as any)?.phases || [];
  for (const phase of phases) {
    if (Array.isArray(phase.artifacts)) {
      const initialLength = phase.artifacts.length;
      phase.artifacts = phase.artifacts.filter((a: any) => String(a.id) !== artifactId);
      if (phase.artifacts.length !== initialLength) {
        await service.updateMissionPhase(missionId, phase.id, { artifacts: phase.artifacts });
        return true;
      }
    }
    if (Array.isArray(phase.tasks)) {
      for (const task of phase.tasks) {
        const taskData = await service.getMissionTask(missionId, task.id);
        if (taskData && Array.isArray(taskData.artifacts)) {
          const initialLength = taskData.artifacts.length;
          taskData.artifacts = taskData.artifacts.filter((a: any) => String(a.id) !== artifactId);
          if (taskData.artifacts.length !== initialLength) {
            await service.updateMissionTask(missionId, task.id, { artifacts: taskData.artifacts });
            return true;
          }
        }
      }
    }
  }

  const missionEvents = await service.listMissionEvents(missionId, { type: 'task_completed' });
  for (const event of missionEvents) {
    if (event.type === 'task_completed' && Array.isArray(event.data?.artifacts)) {
      const initialLength = event.data.artifacts.length;
      event.data.artifacts = event.data.artifacts.filter((a: any) => String(a.id) !== artifactId);
      if (event.data.artifacts.length !== initialLength) {
        return true;
      }
    }
  }

  return false;
}
