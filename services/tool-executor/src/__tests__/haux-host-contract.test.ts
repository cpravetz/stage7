/**
 * Haux host-contract conformance suite.
 *
 * Derived from the Haux v0.13 contract guarantees, mirroring haux's own
 * boundary-test discipline (a synthetic caller, no running Haux server):
 *
 *   1. A gated action is refused without a human decision — stage7's
 *      confirmation halt IS the Gate; the proposal records `proposed`.
 *   2. An approved action executes — the halt passes, the run proceeds.
 *   3. Observed actions are labeled observed — and land `executed`.
 *   4. No credential leakage — a proposal carries the input only as a
 *      sha256 digest; the preview is an empty payload and a label.
 *
 * Plus the M3 posture (high tier gates, always; a proposal cannot
 * self-declare observed), the M6 shadow evaluation (evaluated through the
 * contract, never enforced), and the narrowing discipline (a tenant policy
 * can tighten the escalation tier but never loosen it).
 */

import { setLifecycleSink } from '../services/LifecycleObserver';
import { enforceConfirmation } from '../services/tool-executor-approvals';
import { ConfirmationRequiredError, type Tool } from '../types';
import {
  buildActionProposal,
  decideRun,
  HAUX_DEFAULT_TENANT_ID,
  riskTierFor,
  stage7AgentActor,
} from '../haux/host-contract';
import { recordHauxProposal, setHauxPolicySources } from '../haux/run-seam';
import { hauxProposalsFor, resetHauxProposals } from '../haux/proposal-store';
import { InMemoryPolicyShadowRecorder, contentHash, effectiveEscalationTier, evaluateActionPolicy } from '../haux/vendored/core/index';
import { ActionProposalSchema, SCHEMA_VERSION, type Policy } from '../haux/vendored/protocol/index';

// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-22T00:00:00.000Z');

/** A high-risk stage7 Skill: the author attests `confirmBeforeSend`. */
function makeTool(overrides: Partial<Tool> = {}): Tool {
  return {
    id: 'career-application-execution-orchestrator',
    name: 'Apply to Selected Jobs',
    description: 'Submits applications on the member\'s behalf.',
    type: 'native',
    manifest: {},
    confirmBeforeSend: true,
    actionLabel: 'Apply to selected jobs',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/** An observed stage7 Skill: read-only, no attestation. */
function makeObservedTool(overrides: Partial<Tool> = {}): Tool {
  return makeTool({
    id: 'career-search-listings',
    name: 'Search Job Listings',
    description: 'Reads listings the member saved.',
    confirmBeforeSend: false,
    sideEffectClass: 'read',
    ...overrides,
  });
}

/** A synthetic caller: the run context a stage7 assistant produces. */
function runContext(tool: Tool, input: Record<string, unknown> = {}) {
  return {
    executionId: 'exec_test_1',
    tool,
    input,
    assistantId: 'career',
    tenantId: 'tenant-test',
  };
}

/** Record through the seam, then read the stored proposal back. */
function recordAndRead(tool: Tool, input: Record<string, unknown> = {}) {
  recordHauxProposal(runContext(tool, input));
  const records = hauxProposalsFor('exec_test_1');
  expect(records).toHaveLength(1);
  return records[0].proposal;
}

const hauxPolicy: Policy = {
  policyId: '01JZTESTPOLICY0000000000000' as Policy['policyId'],
  tenantId: 'tenant-test',
  version: 1,
  scope: 'tenant',
  actionTypes: ['stage7.career-application-execution-orchestrator'],
  riskTierCap: 'medium',
  reversibleOnly: true,
  requiredEvidence: [],
  auditSamplingRate: 0,
  killSwitch: false,
  shadowMode: true,
  createdBy: { kind: 'human', id: 'tenant-admin' },
  createdAt: NOW.toISOString(),
};

beforeAll(() => {
  setLifecycleSink({ emit: () => {} }); // no lifecycle noise during contract tests
});

beforeEach(() => {
  resetHauxProposals(); // the store is process-level; each test starts empty
  setHauxPolicySources({ tenantPolicy: null, hauxPolicy: null }); // shipped defaults
});

// ---------------------------------------------------------------------------
// 1. Gated action refused without a decision
// ---------------------------------------------------------------------------

describe('conformance: gated action refused without a decision', () => {
  it('a gated run halts for a human decision before anything executes', () => {
    const state: Record<string, unknown> = { nestedExecutionDepth: 0 };
    expect(() => enforceConfirmation(state as never, makeTool(), { targetRoles: ['PM'] }, 'exec_test_1'))
      .toThrow(ConfirmationRequiredError);
  });

  it('the gated proposal lands proposed in the store, never executed', () => {
    const proposal = recordAndRead(makeTool());
    expect(proposal.status).toBe('proposed');
    expect(proposal.enforcement).toBe('gated');
  });

  it('a high-tier proposal cannot self-declare observed (M3 posture)', () => {
    // The wire schema would accept the lie — enforcement is a producer
    // field — but the host contract derives the label from the tool's own
    // attestation; the seam never passes a caller-chosen value.
    const verdict = decideRun({
      tool: makeTool(),
      runInput: {},
      actor: stage7AgentActor('career'),
      tenantId: HAUX_DEFAULT_TENANT_ID,
      executionId: 'exec_test_1',
      tenantPolicy: null,
      hauxPolicy: null,
      now: NOW,
    });
    expect(verdict.enforcement).toBe('gated');
    expect(verdict.proceed).toBe(false);
    const proposal = recordAndRead(makeTool());
    expect(proposal.enforcement).toBe('gated');
  });

  it('the gate decision unblocks the run — approval executes', () => {
    const state: Record<string, unknown> = { nestedExecutionDepth: 0 };
    expect(() =>
      enforceConfirmation(state as never, makeTool(), { confirmation: true, targetRoles: ['PM'] }, 'exec_test_1'),
    ).not.toThrow();
  });

  it('the shipped escalation tier is high, so only the high tier gates', () => {
    expect(effectiveEscalationTier(null)).toBe('high');
    expect(riskTierFor(makeTool())).toBe('high');
    expect(riskTierFor(makeObservedTool())).toBe('low');
  });
});

// ---------------------------------------------------------------------------
// 2. Observed actions labeled observed
// ---------------------------------------------------------------------------

describe('conformance: observed actions are labeled', () => {
  it('a read-only run proceeds without a gate and is recorded observed', () => {
    const verdict = decideRun({
      tool: makeObservedTool(),
      runInput: { query: 'product roles' },
      actor: stage7AgentActor('career'),
      tenantId: HAUX_DEFAULT_TENANT_ID,
      executionId: 'exec_test_1',
      tenantPolicy: null,
      hauxPolicy: null,
      now: NOW,
    });
    expect(verdict.enforcement).toBe('observed');
    expect(verdict.proceed).toBe(true);
    expect(verdict.proposalStatus).toBe('executed');
  });

  it('the observed proposal lands executed in the store, never queued', () => {
    const proposal = recordAndRead(makeObservedTool());
    expect(proposal.status).toBe('executed');
    expect(proposal.enforcement).toBe('observed');
  });

  it('an unattested external-side-effect Skill is medium tier — observed under the shipped posture', () => {
    const tool = makeObservedTool({ sideEffectClass: undefined });
    expect(riskTierFor(tool)).toBe('medium');
    expect(riskTierFor(tool) === 'high').toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. No credential leakage
// ---------------------------------------------------------------------------

describe('conformance: no credential leakage', () => {
  it('a proposal never carries the run input — the hash is the record', () => {
    const secret = 'sk-live-000-secret-value';
    const proposal = recordAndRead(makeTool(), { apiKey: secret, targetRoles: ['PM'] });
    expect(JSON.stringify(proposal)).not.toContain(secret);
  });

  it('the preview payload is empty and the summary names no input value', () => {
    const proposal = buildActionProposal({
      executionId: 'exec_test_1',
      tool: makeTool(),
      runInput: { apiKey: 'sk-live-000-secret-value' },
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      enforcement: 'gated',
      now: NOW,
    });
    expect(proposal.preview.payload).toEqual({});
    expect(JSON.stringify(proposal.preview)).not.toContain('sk-live');
  });

  it('the inputsHash is a sha256 digest, not the input', () => {
    const proposal = buildActionProposal({
      executionId: 'exec_test_1',
      tool: makeTool(),
      runInput: { apiKey: 'sk-live-000-secret-value' },
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      enforcement: 'gated',
      now: NOW,
    });
    expect(proposal.inputsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(proposal.inputsHash).not.toContain('sk-live');
  });

  it('the stored record carries ids, tier, enforcement, and the hash — nothing else', () => {
    // The lifecycle observer's own suite proves this for its envelope; here
    // the seam's contract is restated: the proposal record never carries
    // the run input.
    const proposal = recordAndRead(makeTool(), { apiKey: 'sk-live-000-secret-value' });
    const serialized = JSON.stringify(proposal);
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('sk-live');
  });

  it('the hash is stable on replay and moves with the input', () => {
    const first = buildActionProposal({
      executionId: 'exec_test_1',
      tool: makeTool(),
      runInput: { targetRoles: ['PM'] },
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      enforcement: 'gated',
      now: NOW,
    });
    const replay = buildActionProposal({
      executionId: 'exec_test_1',
      tool: makeTool(),
      runInput: { targetRoles: ['PM'] },
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      enforcement: 'gated',
      now: NOW,
    });
    const other = buildActionProposal({
      executionId: 'exec_test_1',
      tool: makeTool(),
      runInput: { targetRoles: ['designer'] },
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      enforcement: 'gated',
      now: NOW,
    });
    expect(first.inputsHash).toBe(replay.inputsHash);
    expect(first.inputsHash).toBe(contentHash({ toolId: makeTool().id, input: { targetRoles: ['PM'] } }));
    expect(other.inputsHash).not.toBe(first.inputsHash);
  });
});

// ---------------------------------------------------------------------------
// 4. Policy evaluation through the contract
// ---------------------------------------------------------------------------

describe('conformance: policy evaluation via the contract', () => {
  it('a tenant policy in shadow mode is evaluated, never enforced', () => {
    setHauxPolicySources({ tenantPolicy: null, hauxPolicy: hauxPolicy });
    const verdict = decideRun({
      tool: makeTool(),
      runInput: {},
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      executionId: 'exec_test_1',
      tenantPolicy: null,
      hauxPolicy: hauxPolicy,
      now: NOW,
    });
    expect(verdict.policyVerdict?.shadowMode).toBe(true);
    // The M3 label stands regardless of the shadow verdict: high gates.
    expect(verdict.enforcement).toBe('gated');
    expect(verdict.proceed).toBe(false);
  });

  it('a high-tier proposal at or above the medium risk-tier cap receives gate, including in shadow mode', () => {
    const checked = evaluateActionPolicy({
      proposal: {
        actionType: 'stage7.career-application-execution-orchestrator',
        riskTier: 'high',
        reversible: false,
        expiresAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        independentEvidence: [],
      },
      policy: hauxPolicy,
      now: NOW,
    });
    expect(checked.verdict).toBe('gate');
    expect(checked.shadowMode).toBe(true);
  });

  it('a tenant policy may tighten the escalation tier below the shipped default', () => {
    // The unattested external-side-effect Skill is medium tier — observed
    // under the shipped posture, but a tenant naming `medium` tightens it
    // into the Gate.
    const tool = makeObservedTool({ sideEffectClass: undefined });
    expect(riskTierFor(tool)).toBe('medium');
    const verdict = decideRun({
      tool,
      runInput: {},
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      executionId: 'exec_test_1',
      tenantPolicy: { escalationTier: 'medium' },
      hauxPolicy: null,
      now: NOW,
    });
    expect(verdict.escalationTier).toBe('medium');
    expect(verdict.enforcement).toBe('gated');
    expect(verdict.proceed).toBe(false);
  });

  it('a policy attempting to loosen the escalation tier is clamped to the default', () => {
    const verdict = decideRun({
      tool: makeTool(),
      runInput: {},
      actor: stage7AgentActor('career'),
      tenantId: 'tenant-test',
      executionId: 'exec_test_1',
      tenantPolicy: { escalationTier: 'critical' },
      hauxPolicy: null,
      now: NOW,
    });
    expect(effectiveEscalationTier({ escalationTier: 'critical' })).toBe('high');
    expect(verdict.escalationTier).toBe('high');
    expect(verdict.enforcement).toBe('gated');
  });

  it('shadow decisions land in the recorder for the agreement trail', async () => {
    const recorder = new InMemoryPolicyShadowRecorder();
    const decision = await recorder.recordShadowDecision({
      tenantId: 'tenant-test',
      proposalId: 'st7-exec_test_1',
      actionType: 'stage7.career-application-execution-orchestrator',
      verdict: {
        verdict: 'gate',
        reasons: ['risk tier high is at or above the policy risk cap medium'],
        killSwitch: false,
        shadowMode: true,
        checks: [],
      },
      sampled: false,
      humanVerdict: null,
      now: () => NOW.toISOString(),
    });
    await recorder.setHumanVerdict('tenant-test', decision.decisionId, 'reject');
    const decisions = await recorder.listDecisions('tenant-test');
    expect(decisions).toHaveLength(1);
    expect(decisions[0].policyVerdict).toBe('gate');
    expect(decisions[0].humanVerdict).toBe('reject');
  });
});

// ---------------------------------------------------------------------------
// 5. Wire validity
// ---------------------------------------------------------------------------

describe('conformance: proposals are valid on the wire', () => {
  it('every stored proposal parses against the vendored protocol schema', () => {
    const proposal = recordAndRead(makeTool(), { targetRoles: ['PM'] });
    expect(() => ActionProposalSchema.parse(proposal)).not.toThrow();
  });

  it('the pinned wire version is 0.9', () => {
    expect(SCHEMA_VERSION).toBe('0.9');
  });

  it('the proposal names the agent as the actor and the run as the idempotency key', () => {
    const proposal = recordAndRead(makeTool());
    expect(proposal.actor).toEqual({ kind: 'agent', id: 'career' });
    expect(proposal.proposalId).toBe('st7-exec_test_1');
    expect(proposal.idempotencyKey).toBe('exec_test_1');
    expect(proposal.actionType).toBe('stage7.career-application-execution-orchestrator');
    expect(proposal.tenantId).toBe('tenant-test');
  });
});
