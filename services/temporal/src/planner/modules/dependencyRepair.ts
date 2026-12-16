import { Plan, Task } from '@stage7/shared';
import { containsIdentifier, namesProducerArtifact, taskOutputReferences } from './toolAnalysis';

function allTasks(plan: any): Task[] {
  const phases: any[] = Array.isArray(plan?.phases) ? plan.phases : [];
  return phases.flatMap((phase: any) => (Array.isArray(phase?.tasks) ? phase.tasks : []));
}

export function repairDeclaredDependencyInstructions(plan: Plan): number {
    if (!Array.isArray(plan.phases)) return 0;
    const tasks = allTasks(plan);
    const tasksById = new Map(tasks.map((task) => [task.id.toLowerCase(), task]));
    const allTaskIds = new Set(tasks.map((task) => task.id.toLowerCase()));
    const producerArtifactsByTaskId = new Map(
        tasks.map((task) => [task.id.toLowerCase(), task.expectedArtifacts || []]),
    );
    let repairs = 0;

    for (const task of tasks) {
        task.dependsOnTaskIds ??= [];
        const consumedTaskIds = taskOutputReferences(task.systemPrompt, [...allTaskIds]);
        for (const consumedTaskId of consumedTaskIds) {
            const producer = tasksById.get(consumedTaskId.toLowerCase());
            if (producer && !task.dependsOnTaskIds.some((dependencyId) => dependencyId.toLowerCase() === producer.id.toLowerCase())) {
                task.dependsOnTaskIds.push(producer.id);
                repairs++;
            }
        }
        for (const dependencyId of task.dependsOnTaskIds || []) {
            const producer = tasksById.get(dependencyId.toLowerCase());
            if (!producer) continue;

            const namesProducer = containsIdentifier(task.systemPrompt, producer.id);
            const identifiesOutput = consumedTaskIds.has(producer.id.toLowerCase())
                || namesProducerArtifact(task.systemPrompt, producer.id, producerArtifactsByTaskId);
            if (namesProducer && identifiesOutput) continue;

            const outputDescription = producer.expectedArtifacts?.filter(Boolean).join(', ') || producer.title;
            const instruction = `Consume the output from task ${producer.id} (${outputDescription}) as input for this task.`;
            task.systemPrompt = `${task.systemPrompt.trim()}${task.systemPrompt.trim() ? ' ' : ''}${instruction}`;
            consumedTaskIds.add(producer.id.toLowerCase());
            repairs++;
        }
    }

    return repairs;
}
