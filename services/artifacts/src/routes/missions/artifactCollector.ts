import { artifactsService as service } from '../../services/ArtifactsService';
import { isoDate } from './eventUtils';

export interface ArtifactContext {
  phaseId?: string;
  phaseName?: string;
  taskId?: string;
  taskTitle?: string;
  taskStatus?: string;
  expectedArtifacts?: string[];
  phaseStatus?: string;
  createdAt?: string;
}

type PlanPhaseLike = {
  id: string;
  name?: string;
  status?: string;
  artifacts?: unknown[];
  tasks?: Array<{
    id: string;
    title?: string;
    status?: string;
    completedAt?: number | string;
    expectedArtifacts?: string[];
    artifacts?: unknown[];
  }>;
};

export interface ArtifactCollector {
  artifacts: Array<Record<string, unknown>>;
  addArtifactValue: (value: unknown, context?: ArtifactContext) => void;
}

function artifactNameOf(artifact: Record<string, unknown>): string {
  return typeof artifact.name === 'string'
    ? artifact.name
    : typeof artifact.id === 'string' ? artifact.id : 'artifact';
}

function isBlockerArtifact(artifact: Record<string, unknown>): boolean {
  return typeof artifact.content === 'string'
    && (
      /^\s*(?:\*\*)?Blocker(?:\*\*)?\s*:/i.test(artifact.content)
      || /^\s*(?:Execution outcome|Artifact status)\b.{0,120}\b(?:blocked|failed|not created)\b/i.test(artifact.content)
    );
}

function expectedStatus(phaseStatus: string | undefined): string {
  return phaseStatus === 'approved'
    ? 'approved'
    : phaseStatus === 'completed'
      ? 'completed'
      : phaseStatus === 'awaiting_approval' || phaseStatus === 'awaiting_review'
        ? 'in_review'
        : 'draft';
}

function enrichArtifact(
  artifact: Record<string, unknown>,
  context: ArtifactContext,
  missionId: string,
  name: string,
  expected: boolean,
  isBlocker: boolean,
): Record<string, unknown> {
  const artifactLineageId = !isBlocker
    ? `mission:${encodeURIComponent(missionId)}:deliverable:${encodeURIComponent(name.trim().toLocaleLowerCase())}`
    : undefined;
  const legacyLineageId = `mission:${encodeURIComponent(missionId)}:${encodeURIComponent(name.trim().toLocaleLowerCase())}`;
  const needsCanonicalLineage = artifactLineageId
    && (artifact.artifactId === undefined || artifact.artifactId === legacyLineageId);
  return {
    ...artifact,
    ...context.phaseId && typeof artifact.phaseId !== 'string' ? { phaseId: context.phaseId } : {},
    ...context.phaseName && typeof artifact.phaseName !== 'string' ? { phaseName: context.phaseName } : {},
    ...context.taskId && typeof artifact.taskId !== 'string' ? { taskId: context.taskId } : {},
    ...context.taskTitle && typeof artifact.taskTitle !== 'string' ? { taskTitle: context.taskTitle } : {},
    ...context.taskStatus && typeof artifact.taskStatus !== 'string' ? { taskStatus: context.taskStatus } : {},
    ...context.createdAt && typeof artifact.createdAt !== 'string' ? { createdAt: context.createdAt } : {},
    ...isBlocker
      ? { purpose: 'execution-outcome' }
      : artifact.purpose === undefined
      ? {
          purpose: artifact.isDeliverable === true || expected ? 'deliverable' : 'workproduct',
        }
      : {},
    ...needsCanonicalLineage
      ? { artifactId: artifactLineageId }
      : {},
    ...isBlocker || artifact.purpose === 'execution-outcome'
      ? {
          isDeliverable: false,
          ...isBlocker ? { status: 'blocked' } : {},
        }
      : {
          ...artifact.isDeliverable === undefined && expected && artifact.purpose !== 'workproduct'
            ? { isDeliverable: true }
            : {},
          ...artifact.status === undefined && expected
            ? { status: expectedStatus(context.phaseStatus) }
            : {},
        },
  };
}

function artifactDedupKey(enriched: Record<string, unknown>, name: string): string {
  return typeof enriched.artifactId === 'string' && enriched.artifactId
    ? JSON.stringify([
        'artifact',
        enriched.artifactId,
        enriched.phaseId || '',
        enriched.taskId || '',
        enriched.version ?? '',
        enriched.version === undefined ? enriched.url ?? '' : '',
      ])
    : typeof enriched.id === 'string' && enriched.id
    ? JSON.stringify(['id', enriched.id, enriched.version ?? ''])
    : JSON.stringify([
        enriched.phaseId || '',
        enriched.taskId || '',
        name.toLocaleLowerCase(),
        enriched.version ?? '',
        enriched.versionOf ?? '',
        enriched.url ?? '',
      ]);
}

export function createArtifactCollector(missionId: string): ArtifactCollector {
  const artifacts: Array<Record<string, unknown>> = [];
  const seen = new Map<string, number>();
  const addArtifact = (
    artifact: Record<string, unknown>,
    context: ArtifactContext = {},
  ) => {
    const name = artifactNameOf(artifact);
    const expected = context.expectedArtifacts?.some(
      (expectedName) => expectedName.trim().toLocaleLowerCase() === name.trim().toLocaleLowerCase(),
    ) || false;
    const isBlocker = isBlockerArtifact(artifact);
    const enriched = enrichArtifact(artifact, context, missionId, name, expected, isBlocker);
    if (
      enriched.visibility === 'internal'
      || name.toLocaleLowerCase() === 'system-action-receipts.json'
    ) return;
    const key = artifactDedupKey(enriched, name);
    const previousIndex = seen.get(key);
    if (previousIndex === undefined) {
      seen.set(key, artifacts.push(enriched) - 1);
      return;
    }
    artifacts[previousIndex] = { ...artifacts[previousIndex], ...enriched };
  };
  const addArtifactValue = (value: unknown, context: ArtifactContext = {}) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      addArtifact(value as Record<string, unknown>, context);
    } else if (typeof value === 'string') {
      addArtifact({ id: value, name: value }, context);
    }
  };
  return { artifacts, addArtifactValue };
}

export async function collectArtifactsFromPlan(
  plan: any,
  missionId: string,
  collector: ArtifactCollector,
): Promise<void> {
  const { addArtifactValue } = collector;
  for (const artifact of (plan as { artifacts?: unknown[] }).artifacts || []) {
    addArtifactValue(artifact);
  }
  const phases: PlanPhaseLike[] = (plan as { phases?: PlanPhaseLike[] }).phases || [];
  for (const phase of phases) {
    for (const artifact of phase.artifacts || []) {
      addArtifactValue(artifact, { phaseId: phase.id, phaseName: phase.name, phaseStatus: phase.status });
    }
    for (const task of phase.tasks || []) {
      const taskContext: ArtifactContext = {
        phaseId: phase.id,
        phaseName: phase.name,
        taskId: task.id,
        taskTitle: task.title,
        taskStatus: task.status,
        expectedArtifacts: task.expectedArtifacts,
        phaseStatus: phase.status,
        createdAt: isoDate(task.completedAt),
      };
      for (const artifact of task.artifacts || []) {
        addArtifactValue(artifact, taskContext);
      }

      if (!task.artifacts?.length) {
        const storedTask = await service.getMissionTask(missionId, task.id);
        for (const artifact of storedTask?.artifacts || []) {
          addArtifactValue(artifact, {
            ...taskContext,
            taskStatus: typeof storedTask?.status === 'string' ? storedTask.status : task.status,
            createdAt: isoDate(storedTask?.completedAt)
              ? isoDate(storedTask?.completedAt)
              : taskContext.createdAt,
          });
        }
      }
    }
  }
}

export function collectArtifactsFromOutput(
  state: any,
  plan: any,
  collector: ArtifactCollector,
): void {
  const { addArtifactValue } = collector;
  const outputAny = state?.output as Record<string, unknown> | undefined;
  if (outputAny?.outputs && typeof outputAny.outputs === 'object') {
    const phases = (outputAny.outputs as { phases?: Array<{
      phaseId: string;
      name?: string;
      status?: string;
      tasks?: Array<{ taskId: string; status: string; title?: string; completedAt?: number | string; artifacts?: unknown[] }>;
    }> }).phases || [];
    for (const phase of phases) {
      for (const task of phase.tasks || []) {
        for (const artifact of task.artifacts || []) {
          const plannedTask = (plan as { phases?: Array<{ id: string; tasks?: Array<{ id: string; expectedArtifacts?: string[] }> }> } | undefined)
            ?.phases?.find((candidate) => candidate.id === phase.phaseId)
            ?.tasks?.find((candidate) => candidate.id === task.taskId);
          const plannedPhase = (plan as { phases?: Array<{ id: string; status?: string }> } | undefined)
            ?.phases?.find((candidate) => candidate.id === phase.phaseId);
          addArtifactValue(artifact, {
            phaseId: phase.phaseId,
            phaseName: phase.name,
            taskId: task.taskId,
            taskTitle: task.title,
            taskStatus: task.status,
            phaseStatus: plannedPhase?.status || phase.status,
            createdAt: isoDate(task.completedAt),
            expectedArtifacts: plannedTask?.expectedArtifacts,
          });
        }
      }
    }
  }
}

export function collectArtifactsFromEvents(
  missionEvents: any[],
  plan: any,
  collector: ArtifactCollector,
): void {
  const { addArtifactValue } = collector;
  const phases = (plan as {
    phases?: Array<{ id: string; name?: string; status?: string; tasks?: Array<{ id: string; title?: string; expectedArtifacts?: string[] }> }>;
  } | undefined)?.phases || [];
  for (const event of missionEvents) {
    if (event.type !== 'task_completed' || !Array.isArray(event.data?.artifacts)) continue;
    const phaseId = typeof event.data.phaseId === 'string' ? event.data.phaseId : undefined;
    const taskId = typeof event.data.taskId === 'string' ? event.data.taskId : undefined;
    const phase = phases.find((candidate) => candidate.id === phaseId);
    const task = phase?.tasks?.find((candidate) => candidate.id === taskId);
    for (const artifact of event.data.artifacts) {
      addArtifactValue(artifact, {
        phaseId,
        phaseName: phase?.name,
        taskId,
        taskTitle: typeof event.data.taskTitle === 'string' ? event.data.taskTitle : task?.title,
        taskStatus: 'completed',
        expectedArtifacts: task?.expectedArtifacts,
        phaseStatus: phase?.status,
        createdAt: isoDate(event.timestamp),
      });
    }
  }
}

export function finalizeArtifactVersions(artifacts: Array<Record<string, unknown>>): void {
  const versionGroups = new Map<string, number[]>();
  artifacts.forEach((artifact, index) => {
    if (typeof artifact.artifactId !== 'string') return;
    const group = versionGroups.get(artifact.artifactId) || [];
    group.push(index);
    versionGroups.set(artifact.artifactId, group);
  });
  for (const [lineageId, indexes] of versionGroups) {
    void lineageId;
    const orderedIndexes = indexes.slice().sort((left, right) => {
      const leftCreated = typeof artifacts[left].createdAt === 'string'
        ? Date.parse(artifacts[left].createdAt as string)
        : Number.NaN;
      const rightCreated = typeof artifacts[right].createdAt === 'string'
        ? Date.parse(artifacts[right].createdAt as string)
        : Number.NaN;
      if (Number.isFinite(leftCreated) && Number.isFinite(rightCreated) && leftCreated !== rightCreated) {
        return leftCreated - rightCreated;
      }
      return left - right;
    });
    const assignedVersions = new Set(
      indexes.map((index) => Number(artifacts[index].version)).filter((version) => Number.isFinite(version) && version > 0),
    );
    let nextVersion = 1;
    for (const index of orderedIndexes) {
      if (artifacts[index].version === undefined) {
        while (assignedVersions.has(nextVersion)) nextVersion += 1;
        artifacts[index].version = nextVersion;
        assignedVersions.add(nextVersion);
        nextVersion += 1;
      } else {
        nextVersion = Math.max(nextVersion, (Number(artifacts[index].version) || 0) + 1);
      }
      artifacts[index].isLatest = false;
    }
    const latestIndex = indexes.reduce((latest, candidate) =>
      Number(artifacts[candidate].version) > Number(artifacts[latest].version) ? candidate : latest,
    indexes[0]);
    artifacts[latestIndex].isLatest = true;
  }
}
