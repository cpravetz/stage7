import {
  generateValidPlan,
  applyDeterministicFixes,
  validate,
  LocusFailureTracker,
  missionTaskActionIssues,
  missionTaskDependencyIssues,
  PLANNER_SYSTEM_PROMPT,
  PlannerProgress,
} from '../src/planner/MissionPlanner';
import { BRAIN_MODEL_SELECTION_EXHAUSTED, BRAIN_MODEL_SELECTION_RETRY, Plan } from '@stage7/shared';

function complete(deliverables = 'deliverables') {
  const base = (name: string) => ({
    summary: `Produce ${deliverables}`,
    estimatedDuration: 'short',
    estimatedCost: 'low',
    requiresClarification: false,
    clarificationQuestions: [],
    clarificationAnswers: [],
    phases: [{
      id: 'phase-1', name: `Produce ${name}`, goal: `Produce ${name}`, requiresApproval: false,
      status: 'pending' as const,
      tasks: [{ id: 'phase-1-task-1', title: `Produce ${name}`, description: `Produce ${name}`, agentRole: 'writer', systemPrompt: `Produce ${name}`, dependsOnTaskIds: [], expectedArtifacts: [], requiredActions: [], status: 'pending', artifacts: [] }],
    }],
  });
  return jest.fn().mockImplementation(async () => JSON.stringify(base('deliverable 1')));
}

function validPlan(phaseCount = 1): Plan {
  return {
    summary: phaseCount === 1 ? 'Complete deliverable 1' : 'Produce two deliverables',
    estimatedDuration: 'short',
    estimatedCost: 'low',
    requiresClarification: false,
    clarificationQuestions: [],
    clarificationAnswers: [],
    phases: Array.from({ length: phaseCount }, (_, i) => ({
      id: `phase-${i + 1}`, name: `Deliverable ${i + 1}`, goal: `Produce deliverable ${i + 1}`,
      requiresApproval: false, status: 'pending' as const,
      tasks: [{
        id: `task-${i + 1}`, title: `Complete deliverable ${i + 1}`, description: `Complete deliverable ${i + 1}`,
        agentRole: 'analyst', systemPrompt: `Complete deliverable ${i + 1}.`, dependsOnTaskIds: [],
        expectedArtifacts: [`deliverable-${i + 1}.md`], requiredActions: [], status: 'pending', artifacts: [],
      }],
    })),
  };
}

function humanRolePlan(): Plan {
  const plan = validPlan();
  plan.phases[0]!.tasks[0]!.agentRole = 'Human';
  return plan;
}

function cyclicPlan(): Plan {
  const plan = validPlan();
  const second = {
    ...plan.phases[0]!.tasks[0]!,
    id: 'task-2',
    title: 'Complete deliverable 2',
    description: 'Complete deliverable 2',
    systemPrompt: 'Complete deliverable 2.',
    expectedArtifacts: ['deliverable-2.md'],
    dependsOnTaskIds: ['task-1'],
  };
  plan.phases[0]!.tasks[0]!.dependsOnTaskIds = ['task-2'];
  plan.phases[0]!.tasks.push(second);
  return plan;
}

describe('MissionPlanner (part 2)', () => {
  it('accepts one phase with more than five dependency-ordered tasks', async () => {
    const requests: any[] = [];
    const complete = jest.fn().mockImplementation(async (request: any) => {
      requests.push(request);
      return JSON.stringify({
        summary: 'Build the deliverable in stages',
        estimatedDuration: 'long',
        estimatedCost: 'medium',
        requiresClarification: false,
        clarificationQuestions: [],
        clarificationAnswers: [],
        phases: [{
          id: 'phase-1',
          name: 'Sequential build',
          goal: 'Build a deliverable through six ordered tasks',
          requiresApproval: false,
          status: 'pending',
          tasks: Array.from({ length: 6 }, (_, i) => ({
            id: `task-${i + 1}`,
            title: `Step ${i + 1}`,
            description: `Complete step ${i + 1} using the prior step's output.`,
            agentRole: 'analyst',
            systemPrompt: `Do step ${i + 1} and hand off its result.`,
            dependsOnTaskIds: i === 0 ? [] : [`task-${i}`],
            expectedArtifacts: [`step-${i + 1}.txt`],
            requiredActions: [],
            status: 'pending',
            artifacts: [],
          })),
        }],
      });
    });
    const generated = await generateValidPlan('Build the deliverable in stages', undefined, 'mission-long-phase', complete);
    expect(requests).toHaveLength(1);
    expect(generated.phases[0]!.tasks).toHaveLength(6);
    expect(generated.phases[0]!.tasks.at(-1)!.dependsOnTaskIds).toEqual(['task-5']);
  });
  it('accepts plans with more than seven phases', async () => {
    const requests: any[] = [];
    const complete = jest.fn().mockImplementation(async (request: any) => {
      requests.push(request);
      return JSON.stringify({
        summary: 'Run a multi-phase mission',
        estimatedDuration: 'long',
        estimatedCost: 'high',
        requiresClarification: false,
        clarificationQuestions: [],
        clarificationAnswers: [],
        phases: Array.from({ length: 9 }, (_, i) => ({
          id: `phase-${i + 1}`,
          name: `Phase ${i + 1}`,
          goal: `Do phase ${i + 1}`,
          requiresApproval: false,
          status: 'pending',
          tasks: [{
            id: `task-${i + 1}`,
            title: `Phase ${i + 1} task`,
            description: `Complete phase ${i + 1}.`,
            agentRole: 'analyst',
            systemPrompt: `Do the work for phase ${i + 1}.`,
            dependsOnTaskIds: [],
            expectedArtifacts: [],
            requiredActions: [],
            status: 'pending',
            artifacts: [],
          }],
        })),
      });
    });
    const generated = await generateValidPlan('Run a multi-phase mission', undefined, 'mission-many-phases', complete);
    expect(requests).toHaveLength(1);
    expect(generated.phases).toHaveLength(9);
  });
  it('renames duplicate task ids deterministically without a second Brain call', async () => {
    const requests: any[] = [];
    const plan = validPlan(2);
    plan.phases[1]!.tasks[0]!.id = 'task-1'; // duplicate of phase-1's task id
    const complete = jest.fn().mockImplementation(async (request: any) => { requests.push(request); return JSON.stringify(plan); });
    const generated = await generateValidPlan('Produce two deliverables', undefined, 'mission-duplicate-ids', complete);
    expect(requests).toHaveLength(1);
    const ids = generated.phases.flatMap((phase) => phase.tasks.map((task) => task.id));
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('remediates a plan that assigns executable work to a human role with a narrow task patch', async () => {
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt === 1) return JSON.stringify(humanRolePlan());
      const task = humanRolePlan().phases[0]!.tasks[0]!;
      task.agentRole = 'analyst';
      return JSON.stringify(task);
    });
    const generated = await generateValidPlan('Produce deliverable 1', undefined, 'mission-human-remediation', complete);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.prompt).toContain('agentRole "Human" is not executable');
    expect(requests[1]!.prompt).toContain('same id "task-1"');
    expect(requests[1]!.systemPrompt).toContain('correcting one part of an existing mission plan');
    expect(generated.phases[0]!.tasks[0]!.agentRole).toBe('analyst');
  });
  it('rejects dependency cycles and remediates the tasks in the cycle', async () => {
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt === 1) return JSON.stringify(cyclicPlan());
      const idMatch = request.prompt.match(/same id "([^"]+)"/);
      const task = cyclicPlan().phases[0]!.tasks.find((candidate) => candidate.id === (idMatch?.[1] || ''))!;
      task.dependsOnTaskIds = [];
      return JSON.stringify(task);
    });
    const generated = await generateValidPlan('Produce deliverable 1', undefined, 'mission-cycle', complete);
    expect(requests.some((request) => /cycle/.test(request.prompt))).toBe(true);
    // The returned plan has no cyclic dependency.
    const tasks = generated.phases[0]!.tasks;
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const acyclic = (id: string): boolean => {
      if (visiting.has(id)) return false;
      if (visited.has(id)) return true;
      visiting.add(id);
      for (const dep of byId.get(id)?.dependsOnTaskIds || []) {
        if (!acyclic(dep)) return false;
      }
      visiting.delete(id);
      visited.add(id);
      return true;
    };
    expect(tasks.every((task) => acyclic(task.id))).toBe(true);
  });
  it('remediates each locus with its own focused request instead of one big batch', async () => {
    const requests: any[] = [];
    const plan = validPlan(4);
    plan.phases.forEach((phase) => { phase.tasks[0]!.agentRole = 'Human'; });
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt === 1) return JSON.stringify(plan);
      const idMatch = request.prompt.match(/same id "([^"]+)"/);
      const corrected = validPlan(4);
      const task = corrected.phases.flatMap((phase) => phase.tasks).find((candidate) => candidate.id === (idMatch?.[1] || '')) || corrected.phases[0]!.tasks[0]!;
      task.agentRole = 'analyst';
      return JSON.stringify(task);
    });
    const generated = await generateValidPlan('Produce four deliverables', undefined, 'mission-batch', complete);
    // 1 full-plan call + 4 concurrent per-task remediation calls.
    expect(requests).toHaveLength(5);
    expect(generated.phases.every((phase) => phase.tasks.every((task) => task.agentRole !== 'Human'))).toBe(true);
  });
  it('re-asks a narrow task request when the answer returns the wrong id', async () => {
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt === 1) return JSON.stringify(humanRolePlan());
      // First remediation returns a full plan (wrong shape / wrong id) -> rejected.
      if (request.attempt === 2) return JSON.stringify(humanRolePlan());
      // Second remediation returns the corrected task object.
      const task = humanRolePlan().phases[0]!.tasks[0]!;
      task.agentRole = 'analyst';
      return JSON.stringify(task);
    });
    const generated = await generateValidPlan('Produce deliverable 1', undefined, 'mission-id-reask', complete);
    // task-1 had one locus: attempt 2 (rejected) then attempt 3 (accepted).
    expect(requests.length).toBeGreaterThanOrEqual(3);
    expect(generated.phases[0]!.tasks[0]!.agentRole).toBe('analyst');
  });
  it('re-requests the full plan when the first response is not parseable plan JSON', async () => {
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt === 1) return `${JSON.stringify(validPlan())}\n${JSON.stringify(validPlan())}`;
      return JSON.stringify(validPlan());
    });
    const generated = await generateValidPlan('Produce two deliverables', undefined, 'mission-double-json', complete);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests[1]!.systemPrompt).toBe(PLANNER_SYSTEM_PROMPT);
    expect(requests[1]!.prompt).toContain('Create a plan to achieve this goal');
    expect(requests.every((request) => !request.prompt.includes('Fix only the JSON syntax'))).toBe(true);
    expect(generated.phases).toHaveLength(1);
  });
  it('re-requests the full plan after an empty completion without abandoning the attempt', async () => {
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt === 1) return '';
      return JSON.stringify(validPlan());
    });
    const generated = await generateValidPlan('Produce two deliverables', undefined, 'mission-empty', complete);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.systemPrompt).toBe(PLANNER_SYSTEM_PROMPT);
    expect(generated.phases).toHaveLength(1);
  });
  it('fails only when Brain reports that every eligible model is exhausted', async () => {
    const complete = jest.fn().mockRejectedValue(new Error(`${BRAIN_MODEL_SELECTION_EXHAUSTED}: all eligible models tried`));
    await expect(generateValidPlan('Produce two deliverables', undefined, 'mission-models-exhausted', complete))
      .rejects.toThrow('Brain exhausted every eligible model');
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it('does not restart planning when Agent Runtime reports model routing made no progress', async () => {
    const complete = jest.fn(async (): Promise<string> => {
      throw new Error(`Brain model routing made no progress after 2 retry request(s): ${BRAIN_MODEL_SELECTION_RETRY}; 2 eligible model(s) remain untried`);
    });
    await expect(generateValidPlan('Produce two deliverables', undefined, 'mission-routing-no-progress', complete))
      .rejects.toThrow('Brain routing did not complete within the current planner task');
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it('does not retry unrelated Planner or control-plane errors indefinitely', async () => {
    const complete = jest.fn().mockRejectedValue(new Error('invalid API key'));
    await expect(generateValidPlan('Produce two deliverables', undefined, 'mission-invalid-key', complete))
      .rejects.toThrow('Planner Agent request failed on attempt 1: invalid API key');
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it('retries a transient Brain failure instead of failing the mission', async () => {
    const requests: any[] = [];
    const complete = jest.fn()
      .mockRejectedValueOnce(new Error('Brain request failed (503)'))
      .mockImplementation(async (request: any) => { requests.push(request); return JSON.stringify(validPlan()); });
    const generated = await generateValidPlan('Produce two deliverables', undefined, 'mission-transient-retry', complete);
    expect(generated.phases).toHaveLength(1);
    expect(requests[0]!.prompt).toContain('Create a plan to achieve this goal');
  });
  it('retries transient Brain failures while eligible models remain', async () => {
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt <= 2) throw new Error('Brain request failed (503)');
      return JSON.stringify(validPlan());
    });
    const generated = await generateValidPlan('Produce two deliverables', undefined, 'mission-many-transient', complete);
    expect(requests).toHaveLength(3);
    expect(generated.phases).toHaveLength(1);
  });
  it('bounds repeated transient Brain failures with a specific error', async () => {
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      throw new Error('Brain request failed (503)');
    });
    await expect(generateValidPlan('Produce two deliverables', undefined, 'mission-transient-cap', complete))
      .rejects.toThrow('3 transient Brain retries');
    expect(requests).toHaveLength(4);
  });
  it('accepts a plan whose phase object was closed twice', async () => {
    const broken = `{"summary":"Produce two deliverables","estimatedDuration":"short","estimatedCost":"low","requiresClarification":false,"clarificationQuestions":[],"clarificationAnswers":[],"phases":[{"id":"phase-1","name":"Deliverable 1","goal":"Produce deliverable 1","requiresApproval":false,"status":"pending","tasks":[{"id":"task-1","title":"Complete deliverable 1","description":"Complete deliverable 1","agentRole":"analyst","systemPrompt":"Complete deliverable 1","dependsOnTaskIds":[],"expectedArtifacts":["deliverable-1.md"],"requiredActions":[],"status":"pending","artifacts":[]}]}}}`;
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => { requests.push(request); return broken; });
    const generated = await generateValidPlan('Produce two deliverables', undefined, 'mission-broken-phase', complete);
    expect(requests).toHaveLength(1);
    expect(generated.phases).toHaveLength(1);
  });
  it('remediates a large plan without ever sending the whole plan to the Brain', async () => {
    const big = (tag: string) => `${tag} `.repeat(800); // ~4000 chars per field
    const plan = validPlan(3);
    plan.phases[0]!.tasks[0]!.description = big('alpha');
    plan.phases[1]!.tasks[0]!.description = big('bravo');
    plan.phases[2]!.tasks[0]!.description = big('charlie');
    plan.phases[0]!.tasks[0]!.agentRole = 'Human'; // the one field to remediate
    const requests: any[] = [];
    const complete = jest.fn(async (request: any) => {
      requests.push(request);
      if (request.attempt === 1) return JSON.stringify(plan);
      const task = validPlan(3).phases[0]!.tasks[0]!;
      task.agentRole = 'analyst';
      task.description = plan.phases[0]!.tasks[0]!.description; // keep its own (large) field
      return JSON.stringify(task);
    });
    const generated = await generateValidPlan('Produce three deliverables', undefined, 'mission-large-plan', complete);
    // The plan is large (>12000 chars), but no Brain request contains the whole plan.
    const fullPlanJson = JSON.stringify(plan);
    expect(fullPlanJson.length).toBeGreaterThan(12000);
    const remediation = requests[1]!;
    // The remediation only carries the single task, never the other tasks' content.
    expect(remediation.prompt).not.toContain(big('bravo').trim());
    expect(remediation.prompt).not.toContain(big('charlie').trim());
    expect(remediation.prompt).toContain('Correct only this task');
    expect(generated.phases[0]!.tasks[0]!.agentRole).toBe('analyst');
  });
});
