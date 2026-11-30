import { Plan } from '@stage7/shared';
import { getMissionResumeProgress } from '../src/recovery/missionProgress';

describe('mission resume progress', () => {
  it('derives completed work and the first incomplete task from the persisted plan', () => {
    const plan: Plan = {
      summary: 'Resume safely',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [
        {
          id: 'phase-1',
          name: 'Completed',
          goal: 'Finish the first phase',
          requiresApproval: false,
          status: 'completed',
          tasks: [{
            id: 'task-1',
            title: 'Completed task',
            description: 'Already finished.',
            agentRole: 'worker',
            systemPrompt: 'Work.',
            expectedArtifacts: [],
            status: 'completed',
            artifacts: [],
          }],
        },
        {
          id: 'phase-2',
          name: 'Interrupted',
          goal: 'Continue the mission',
          requiresApproval: false,
          status: 'in_progress',
          tasks: [
            {
              id: 'task-2',
              title: 'Pending task',
              description: 'Needs execution.',
              agentRole: 'worker',
              systemPrompt: 'Work.',
              expectedArtifacts: [],
              status: 'pending',
              artifacts: [],
            },
            {
              id: 'task-3',
              title: 'Saved task',
              description: 'Completed before interruption.',
              agentRole: 'worker',
              systemPrompt: 'Work.',
              expectedArtifacts: [],
              status: 'completed',
              artifacts: [],
            },
          ],
        },
      ],
    };

    expect(getMissionResumeProgress(plan)).toEqual({
      checkpoint: {
        version: 1,
        plan,
        completedTasks: [
          { phaseId: 'phase-1', taskId: 'task-1' },
          { phaseId: 'phase-2', taskId: 'task-3' },
        ],
        completedPhases: ['phase-1'],
      },
      resumeFromPhaseId: 'phase-2',
      resumeFromTaskId: 'task-2',
    });
  });
});

import {
  recoveryProgressSignature,
  hasRecoveryProgress,
  hasEvidenceRecoveryProgress,
  recoveryEvidenceState,
  missionExecutionEvidenceGaps,
  phaseRequirementEvidenceGaps,
  classifyMissionCompletionGaps,
  missionGapTextForUser,
  recoveryTaskDependencies,
  MAX_PHASE_RECOVERY_ROUNDS_SAFETY,
  MAX_NO_PROGRESS_RECOVERY_ATTEMPTS,
  type MissionPhaseEvidence,
} from '../src/types/workflow';

describe('progress-aware recovery (Tasks 3/7)', () => {
  it('rejects heading-only and placeholder artifacts as deliverables', () => {
    const plan: Plan = {
      summary: 'Build product', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Implementation', goal: 'Produce the product',
        requiresApproval: false, status: 'completed',
        tasks: [{
          id: 'task-1', title: 'Create product', description: 'Write the implementation',
          agentRole: 'mission-executor', systemPrompt: 'Implement the product',
          status: 'completed', expectedArtifacts: ['website.zip'], artifacts: [],
        }],
      }],
    };
    const headingOnly: MissionPhaseEvidence = {
      phaseId: 'phase-1', status: 'completed',
      tasks: [{
        taskId: 'task-1', status: 'completed',
        artifacts: [{ name: 'website.zip', type: 'text', content: '# Website\n## Under construction' }],
      }],
    };
    expect(missionExecutionEvidenceGaps(plan, [headingOnly]).join(' '))
      .toContain('missing expected artifact');
  });

  it('counts relevant evidence, not changing gap wording or unrelated artifacts, as recovery progress', () => {
    const before = recoveryProgressSignature({ gaps: ['First wording'], artifactNames: [] });
    const evidence = recoveryEvidenceState([{
      taskId: 'task-1', status: 'completed',
      artifacts: [{ name: 'unrelated.txt', type: 'text', content: 'text' }],
    }], ['required.txt']);
    const unchanged = recoveryProgressSignature({ gaps: ['Different wording'], ...evidence });
    expect(hasEvidenceRecoveryProgress(before, unchanged)).toBe(false);
    const resolved = recoveryEvidenceState([{
      taskId: 'task-1', status: 'completed',
      artifacts: [{ name: 'required.txt', type: 'text', content: 'result' }],
    }], ['required.txt']);
    expect(hasEvidenceRecoveryProgress(unchanged, recoveryProgressSignature({ gaps: ['Different wording'], ...resolved }))).toBe(true);
  });

  it('requires phase artifacts to exist even if a reviewer claims success', () => {
    const plan: Plan = {
      summary: 'Create a tool', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Create', goal: 'Create a tool', requiresApproval: false, status: 'in_progress',
        tasks: [{
          id: 'task-1', title: 'Create', description: 'Create the tool', agentRole: 'worker',
          systemPrompt: 'Create', expectedArtifacts: ['tool.json'], status: 'completed', artifacts: [],
        }],
      }],
    };
    const output: MissionPhaseEvidence = {
      phaseId: 'phase-1', status: 'in_progress',
      tasks: [{ taskId: 'task-1', status: 'completed', artifacts: [], output: 'Done' }],
    };
    expect(phaseRequirementEvidenceGaps(plan, 'phase-1', output)).toEqual([
      expect.stringContaining('missing expected artifact "tool.json"'),
    ]);
    output.tasks[0].artifacts = [{ name: 'tool.json', type: 'text', content: '{"created":true}' }];
    expect(phaseRequirementEvidenceGaps(plan, 'phase-1', output)).toEqual([]);
  });

  it('detects no-progress when gaps and evidence state are unchanged, and progress when state changes', () => {
    const base = {
      gaps: ['Task "Send" (task-1) did not complete the required step "sms".'],
      completedTaskIds: ['task-1'],
      completedTaskStatuses: ['task-1:incomplete'],
      artifactNames: ['system-action-receipts.json'],
      outputs: ['No verified send.'],
    };
    const sig1 = recoveryProgressSignature(base);
    expect(hasRecoveryProgress(undefined, sig1)).toBe(true);
    expect(hasRecoveryProgress(sig1, recoveryProgressSignature(base))).toBe(false);
    expect(hasRecoveryProgress(sig1, recoveryProgressSignature({ ...base, artifactNames: ['system-action-receipts.json','sms-proof.txt'] }))).toBe(true);
    expect(hasRecoveryProgress(sig1, recoveryProgressSignature({ ...base, gaps: ['Different gap'] }))).toBe(true);
  });

  it('retains anti-runaway safety ceilings', () => {
    expect(MAX_PHASE_RECOVERY_ROUNDS_SAFETY).toBeGreaterThanOrEqual(5);
    expect(MAX_NO_PROGRESS_RECOVERY_ATTEMPTS).toBeGreaterThanOrEqual(2);
  });

  it('credits recovery evidence toward the original unmet requirement without weakening binding checks', () => {
    const plan: Plan = {
      summary: 'Send text',
      estimatedDuration: 'short',
      estimatedCost: 'low',
      requiresClarification: false,
      clarificationQuestions: [],
      clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Send', goal: 'Send', requiresApproval: false, status: 'in_progress',
        tasks: [
          {
            id: 'task-1', title: 'Send text', description: 'Send SMS to recipient', agentRole: 'worker',
            systemPrompt: 'Send', dependsOnTaskIds: [], expectedArtifacts: [], requiresExternalAction: true,
            requiredActions: [], status: 'incomplete', artifacts: [],
          },
          {
            id: 'phase-1-mission-recovery-1', title: 'Recovery', description: 'Recover send', agentRole: 'assistant',
            systemPrompt: 'Recover', dependsOnTaskIds: ['task-1'], expectedArtifacts: [], requiredActions: [],
            status: 'completed', artifacts: [],
          },
        ],
      }],
    };
    // Recovery task produced an authoritative matching receipt; original task record is incomplete.
    const phases: MissionPhaseEvidence[] = [{
      phaseId: 'phase-1', status: 'in_progress',
      tasks: [
        { taskId: 'task-1', status: 'incomplete', artifacts: [], output: 'No verified send.' },
        {
          taskId: 'phase-1-mission-recovery-1', status: 'completed',
          artifacts: [{
            name: 'system-action-receipts.json', type: 'evidence', purpose: 'execution-outcome',
            content: JSON.stringify([{
              toolId: 'text-service-twilio-sms', outcome: 'success', executionId: 'exec-1',
              operation: 'send_sms', providerRequestId: 'SM1',
              binding: { operation: 'send_sms', recipients: ['+15551234567'], message: 'Hello' },
              content: JSON.stringify({ sid: 'SM1', to: '+15551234567', body: 'Hello', status: 'sent' }),
            }]),
          }],
        },
      ],
    }];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual([]);

    // Unrelated receipt must NOT credit the original requirement (binding preserved).
    phases[0].tasks[1].artifacts[0].content = JSON.stringify([{ toolId: 'email', outcome: 'success', content: '{"ok":true}' }]);
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining('Task "Send text" (task-1)'),
    ]));
  });

  it('bounds recovery dependencies while keeping original and recent completed evidence', () => {
    const makeTask = (id: string, status: 'completed' | 'failed') => ({
      id, title: id, description: id, agentRole: 'worker', systemPrompt: id,
      status, artifacts: [],
    });
    const tasks = [
      makeTask('source', 'completed'),
      makeTask('failed-source', 'failed'),
      ...Array.from({ length: 700 }, (_, i) => makeTask(`phase-1-mission-recovery-${i + 1}`, 'completed')),
    ];
    const selected = recoveryTaskDependencies(tasks, tasks.map((task) => ({ taskId: task.id })), ['source']);
    expect(selected).toHaveLength(7);
    expect(selected).toContain('source');
    expect(selected).not.toContain('failed-source');
    expect(selected).not.toContain('phase-1-mission-recovery-1');
    expect(selected).toContain('phase-1-mission-recovery-700');
  });

  it('ignores superseded recovery failures but retains unresolved and uncertain outcomes', () => {
    const makeTask = (id: string, status: 'completed' | 'failed') => ({
      id, title: id, description: id, agentRole: 'worker', systemPrompt: id,
      status, artifacts: [],
    });
    const original = makeTask('task-1', 'completed');
    const failed = makeTask('phase-1-mission-recovery-1', 'failed');
    const recovered = makeTask('phase-1-mission-recovery-2', 'completed');
    const plan: Plan = {
      summary: 'Work', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{ id: 'phase-1', name: 'Work', goal: 'Work', requiresApproval: false,
        status: 'completed', tasks: [original, failed, recovered] }],
    };
    const phases: MissionPhaseEvidence[] = [{
      phaseId: 'phase-1', status: 'completed', tasks: [
        { taskId: original.id, status: 'completed', artifacts: [] },
        { taskId: failed.id, status: 'failed', artifacts: [], output: 'Tool unavailable' },
        { taskId: recovered.id, status: 'completed', artifacts: [] },
      ],
    }];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual([]);
    phases[0].tasks[1].output = 'Outcome unknown';
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining(failed.id),
    ]));
    phases[0].tasks[1].output = 'Tool unavailable';
    phases[0].tasks[1].artifacts = [{
      name: 'system-action-receipts.json', type: 'evidence',
      content: JSON.stringify([{ toolId: 'send', outcome: 'failure', outcomeKnown: false }]),
    }];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining(failed.id),
    ]));
    phases[0].tasks[1].artifacts = [{ name: 'system-action-receipts.json', type: 'evidence', content: '{' }];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining(failed.id),
    ]));
    phases[0].tasks[1].artifacts = [];
    plan.phases[0].tasks[1].expectedArtifacts = ['required-report'];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining('required-report'),
    ]));
    plan.phases[0].tasks[1].expectedArtifacts = [];
    phases[0].tasks[2].status = 'failed';
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining(failed.id),
    ]));
  });

  it('uses the plan-recorded outcome when a phase result entry was lost', () => {
    const plan: Plan = {
      summary: 'Research', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Research', goal: 'Research', requiresApproval: false, status: 'in_progress',
        tasks: [{
          id: 'task-1', title: 'Research', description: 'Research', agentRole: 'worker',
          systemPrompt: 'Research', expectedArtifacts: ['research.md'], status: 'completed',
          output: 'Research complete.',
          artifacts: [{ name: 'research.md', type: 'text', content: '# Findings\nReal findings.' }],
        }],
      }],
    };
    // The in-memory phase evidence lost the task entry, but the plan still
    // records that it finished and what it produced. That is a data/state
    // problem, not evidence that the task never ran.
    expect(missionExecutionEvidenceGaps(plan, [{ phaseId: 'phase-1', status: 'in_progress', tasks: [] }]))
      .toEqual([]);
  });

  it('credits a completed recovery artifact for a missing original result without masking missing actions', () => {
    const original = {
      id: 'task-1', title: 'Research', description: 'Research', agentRole: 'worker',
      systemPrompt: 'Research', expectedArtifacts: ['research.md'], status: 'pending' as const, artifacts: [],
    };
    const recovery = {
      ...original, id: 'phase-1-mission-recovery-1', title: 'Recovery',
      status: 'completed' as const,
      artifacts: [{ name: 'research.md', type: 'text', content: 'Findings.' }],
    };
    const plan: Plan = {
      summary: 'Research', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{ id: 'phase-1', name: 'Research', goal: 'Research', requiresApproval: false,
        status: 'completed', tasks: [original, recovery] }],
    };
    const phases: MissionPhaseEvidence[] = [{ phaseId: 'phase-1', status: 'completed',
      tasks: [{ taskId: recovery.id, status: 'completed', artifacts: recovery.artifacts }] }];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual([]);
    phases[0].tasks[0].status = 'incomplete';
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining('has no execution result'),
    ]));
    phases[0].tasks[0].status = 'completed';
    plan.phases[0].tasks[0].requiresExternalAction = true;
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining('has no execution result'),
    ]));
    plan.phases[0].tasks[0].requiresExternalAction = false;
    original.expectedArtifacts = ['different.md'];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining('has no execution result'),
    ]));
  });

  it('only supersedes a failed amendment when later recovery targets it and its outcome is known', () => {
    const amendment = {
      id: 'phase-1-amendment-1', title: 'Fix gap', description: 'Fix', agentRole: 'worker',
      systemPrompt: 'Fix', expectedArtifacts: [], status: 'incomplete' as const, artifacts: [],
    };
    const recovery = { ...amendment, id: 'phase-1-mission-recovery-1', status: 'completed' as const,
      systemPrompt: 'Resolve phase-1-amendment-1' };
    const plan: Plan = {
      summary: 'Research', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{ id: 'phase-1', name: 'Research', goal: 'Research', requiresApproval: false,
        status: 'completed', tasks: [amendment, recovery] }],
    };
    const phases: MissionPhaseEvidence[] = [{ phaseId: 'phase-1', status: 'completed', tasks: [
      { taskId: amendment.id, status: 'incomplete', artifacts: [], output: 'Could not finish.' },
      { taskId: recovery.id, status: 'completed', artifacts: [] },
    ] }];
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual([]);
    phases[0].tasks[0].output = 'Outcome unknown';
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining(amendment.id),
    ]));
    phases[0].tasks[0].output = 'Could not finish.';
    recovery.systemPrompt = 'Resolve another gap';
    expect(missionExecutionEvidenceGaps(plan, phases)).toEqual(expect.arrayContaining([
      expect.stringContaining(amendment.id),
    ]));
  });

  it('never reports a structured payload as a task failure reason', () => {
    const structured = JSON.stringify({
      id: 'content-performance-seo',
      name: 'Content Performance & SEO Insight',
      type: 'code',
      capabilities: [],
      inputSchema: { type: 'object', properties: {} },
      outputs: {},
    });
    const plan: Plan = {
      summary: 'Research', estimatedDuration: 'short', estimatedCost: 'low',
      requiresClarification: false, clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'phase-1', name: 'Research', goal: 'Research', requiresApproval: false, status: 'in_progress',
        tasks: [{
          id: 'task-1', title: 'Research', description: 'Research', agentRole: 'worker',
          systemPrompt: 'Research', expectedArtifacts: [], status: 'incomplete',
          output: structured, artifacts: [],
        }],
      }],
    };
    const gaps = missionExecutionEvidenceGaps(plan, [{
      phaseId: 'phase-1', status: 'in_progress',
      tasks: [{ taskId: 'task-1', status: 'incomplete', artifacts: [], output: structured }],
    }]);
    expect(gaps.join(' ')).not.toContain('content-performance-seo');
    expect(gaps.join(' ')).not.toContain('inputSchema');
    expect(gaps).toEqual(expect.arrayContaining([expect.stringContaining('is incomplete, not completed')]));
  });

  it('classifies data/state gaps as a resumable review, never mission failure', () => {
    expect(classifyMissionCompletionGaps('Research', [
      'Task "Research" (task-1) has no execution result in phase "Research".',
    ])).toMatchObject({ status: 'awaiting_review' });
    expect(classifyMissionCompletionGaps('Research', [
      'Task "Research" (task-1) is missing expected artifact "research.md". No non-empty deliverable content or file reference was recorded.',
    ])).toMatchObject({ status: 'awaiting_review' });
  });

  it('classifies incomplete task recovery gaps as resumable review and removes machine task IDs', () => {
    const gap = 'Task "Resolve mission completion gaps (attempt 1)" (phase-2-mission-recovery-1) is incomplete, not completed.';
    expect(classifyMissionCompletionGaps('Build a business', [gap])).toMatchObject({ status: 'awaiting_review' });
    const userText = missionGapTextForUser(gap);
    expect(userText).not.toContain('phase-2');
    expect(userText).not.toContain('mission-recovery');
  });

  it('does not treat incomplete prerequisites as completed dependencies', () => {    const resume = getMissionResumeProgress({
      summary: 'x', estimatedDuration: 's', estimatedCost: 'l', requiresClarification: false,
      clarificationQuestions: [], clarificationAnswers: [],
      phases: [{
        id: 'p1', name: 'p', goal: 'g', requiresApproval: false, status: 'in_progress',
        tasks: [
          { id: 'a', title: 'a', description: 'a', agentRole: 'w', systemPrompt: 'w', dependsOnTaskIds: [], expectedArtifacts: [], status: 'incomplete', artifacts: [] },
          { id: 'b', title: 'b', description: 'b', agentRole: 'w', systemPrompt: 'w', dependsOnTaskIds: ['a'], expectedArtifacts: [], status: 'pending', artifacts: [] },
        ],
      }],
    } as Plan);
    expect(resume.checkpoint.completedTasks).toEqual([]);
    expect(resume.resumeFromTaskId).toBe('a');
  });
});
