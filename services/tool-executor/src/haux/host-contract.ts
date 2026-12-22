/**
 * The Haux host contract — stage7's implementation of the generic host
 * contract Haux v0.13 exposes (@haux/host-sdk shape, vendored protocol).
 *
 * The contract in one paragraph: every run of a stage7 tool is one
 * ActionProposal, schema-valid against the vendored protocol at the pinned
 * commit. The tool's own author-set `confirmBeforeSend` flag is the risk
 * attestation; the M3 posture derives enforcement from it — high tier is
 * ALWAYS `gated` (the run halts for a human Gate decision through stage7's
 * existing confirmation halt and never executes without one), everything
 * else is `observed` (the run proceeds and is recorded as already
 * executed). The tier is derived from the tool, never accepted from the
 * caller: a proposal cannot self-declare observed.
 *
 * No credential value ever enters a proposal. The preview carries the
 * manifest's action label and an empty payload; the run input is recorded
 * only as a sha256 digest (`contentHash`, the vendored core util). The
 * actor is the agent itself; credential resolution stays in stage7's vault
 * path — the contract never sees, holds, or transmits a secret.
 *
 * Pure over its inputs (`now` is supplied by the caller): replay re-derives
 * every verdict and every proposal exactly. The only stage7-specific
 * vocabulary is the `stage7.` actionType prefix and the default tenant id.
 */

import type { Tool } from '../types';
import {
  ActionProposalSchema,
  SCHEMA_VERSION,
  type ActionProposal,
  type Actor,
  type EnforcementMode,
  type Policy,
  type RiskTier,
} from './vendored/protocol/index';
import {
  contentHash,
  effectiveEscalationTier,
  evaluateActionPolicy,
  InMemoryPolicyShadowRecorder,
  isAtOrAboveTier,
  type TenantPolicy,
} from './vendored/core/index';

/** stage7's tenant id when a deployment names none. */
export const HAUX_DEFAULT_TENANT_ID = 'stage7-local';

/** Gate lifetime: a proposal expires one day after it is proposed. */
const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

/** stage7's agent identity on the wire: the assistant id, kind `agent`. */
export function stage7AgentActor(assistantId?: string): Actor {
  return { kind: 'agent', id: assistantId || 'stage7-assistant' };
}

/**
 * The risk tier a tool attests to, from its own manifest. The tier is the
 * author's declaration (`confirmBeforeSend`), sharpened by the side-effect
 * class — never a caller-chosen value, so a proposal cannot lie upward.
 * M3: high tier gates, always.
 */
export function riskTierFor(tool: Tool): RiskTier {
  if (tool.confirmBeforeSend === true || tool.manifest?.confirmBeforeSend === true) return 'high';
  if (tool.sideEffectClass === 'read' || tool.sideEffectClass === 'idempotent-write') return 'low';
  return 'medium';
}

/** The host's verdict for one run, and the contract facts behind it. */
export interface HostVerdict {
  enforcement: EnforcementMode;
  /** true only when the run may execute without a human Gate decision. */
  proceed: boolean;
  /** The status the proposal records: proposed (gated) or executed (observed). */
  proposalStatus: ActionProposal['status'];
  riskTier: RiskTier;
  escalationTier: RiskTier;
  /** The tenant policy's shadow verdict, when a policy was in force. */
  policyVerdict: { verdict: string; shadowMode: boolean } | null;
}

/**
 * The shadow recorder for tenant-policy decisions — in-memory by contract;
 * recording only, never enforcement. One process-wide instance keeps the
 * agreement trail a Haux deployment reads through its own core.
 */
const shadowRecorder = new InMemoryPolicyShadowRecorder();

export function getShadowRecorder(): InMemoryPolicyShadowRecorder {
  return shadowRecorder;
}

/** Everything the host needs to decide one run. */
export interface DecideRunInput {
  tool: Tool;
  runInput: Record<string, unknown>;
  actor: Actor;
  tenantId: string;
  executionId: string;
  /** The tenant's Haux policy (M6 evaluator); null ships the defaults. */
  tenantPolicy: TenantPolicy | null;
  /** The tenant's action policy (M6); null ships no action policy. */
  hauxPolicy: Policy | null;
  now: Date;
}

/**
 * Decide one run. Pure. The enforcement label comes from the M3 posture —
 * the attested tier against the effective escalation tier — and is NEVER
 * the tenant policy's verdict: a tenant policy in shadow mode is evaluated
 * and recorded, never enforced (its verdict narrows pre-authorization only
 * once the H22 agreement gate opens it, which stage7 does not do).
 */
export function decideRun(input: DecideRunInput): HostVerdict {
  const riskTier = riskTierFor(input.tool);
  const escalationTier = effectiveEscalationTier(input.tenantPolicy);
  const enforcement: EnforcementMode = isAtOrAboveTier(riskTier, escalationTier)
    ? 'gated'
    : 'observed';

  // The tenant action policy is evaluated through the contract when one is
  // in force. In shadow mode the verdict is recorded beside the M3 label;
  // it never changes the label.
  let policyVerdict: HostVerdict['policyVerdict'] = null;
  if (input.hauxPolicy) {
    const checked = evaluateActionPolicy({
      proposal: {
        actionType: `stage7.${input.tool.id}`,
        riskTier,
        reversible: false,
        expiresAt: new Date(input.now.getTime() + PROPOSAL_TTL_MS).toISOString(),
        independentEvidence: [],
      },
      policy: input.hauxPolicy,
      now: input.now,
    });
    policyVerdict = { verdict: checked.verdict, shadowMode: checked.shadowMode };
    void shadowRecorder.recordShadowDecision({
      tenantId: input.tenantId,
      proposalId: `st7-${input.executionId}`,
      actionType: `stage7.${input.tool.id}`,
      verdict: checked,
      sampled: false,
      humanVerdict: null,
      now: () => input.now.toISOString(),
    });
  }

  return {
    enforcement,
    proceed: enforcement === 'observed',
    proposalStatus: enforcement === 'observed' ? 'executed' : 'proposed',
    riskTier,
    escalationTier,
    policyVerdict,
  };
}

/** Everything the host needs to build one run's proposal. */
export interface BuildProposalInput {
  executionId: string;
  tool: Tool;
  runInput: Record<string, unknown>;
  actor: Actor;
  tenantId: string;
  /** The enforcement label — the caller's derive, from decideRun. */
  enforcement: EnforcementMode;
  now: Date;
}

/**
 * Build the run's ActionProposal: schema-valid against the vendored
 * protocol — `ActionProposalSchema.parse` runs on construction, so a
 * malformed proposal is a construction-time error, never a wire surprise —
 * and carrying the input only as a digest. Pure.
 */
export function buildActionProposal(input: BuildProposalInput): ActionProposal {
  const status: ActionProposal['status'] =
    input.enforcement === 'observed' ? 'executed' : 'proposed';
  const proposal = {
    schemaVersion: SCHEMA_VERSION,
    seq: 0,
    actor: input.actor,
    tenantId: input.tenantId,
    timestamp: input.now.toISOString(),
    proposalId: `st7-${input.executionId}`,
    actionType: `stage7.${input.tool.id}`,
    preview: {
      // The manifest's label for humans. Never a payload of the run input —
      // the hash is the record, not the input.
      summary: input.tool.actionLabel ?? input.tool.name,
      payload: {},
    },
    inputsHash: contentHash({ toolId: input.tool.id, input: input.runInput }),
    reversible: false,
    expiresAt: new Date(input.now.getTime() + PROPOSAL_TTL_MS).toISOString(),
    idempotencyKey: input.executionId,
    riskTier: riskTierFor(input.tool),
    frictionType: 'none' as const,
    independentEvidence: [] as ActionProposal['independentEvidence'],
    enforcement: input.enforcement,
    status,
  };
  return ActionProposalSchema.parse(proposal);
}
