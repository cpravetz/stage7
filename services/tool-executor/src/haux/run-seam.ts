/**
 * The Haux run seam — where stage7's run lifecycle meets the host contract.
 *
 * `decideRun` and `buildActionProposal` (host-contract.ts) are pure; this
 * module is the only place they touch a live run. It records one
 * contract-valid ActionProposal per run in the Haux proposal store — a
 * governance record keyed by the executionId, deliberately separate from
 * the Skill EventLog, whose `recent()` surface is the business-event
 * stream tests and clients already count on.
 *
 * The seam is best-effort by construction, matching the RunTrace/EventLog
 * idiom: a run that has already changed data must not be reported as
 * failed — or delayed — because its governance record did not land. A
 * dropped record costs a warn line (ids only) and nothing else.
 *
 * The tier attestation is the author-set `confirmBeforeSend` flag; the
 * enforcement label is derived per the M3 posture (high tier → gated,
 * always). No credential value ever enters a proposal: the preview carries
 * the manifest's action label and an empty payload, and the inputsHash is
 * a digest, not the input.
 */

import type { Tool } from '../types';
import logger from '../utils/logger';
import { storeHauxProposal } from './proposal-store';
import {
  HAUX_DEFAULT_TENANT_ID,
  buildActionProposal,
  decideRun,
  stage7AgentActor,
  type HostVerdict,
} from './host-contract';
import type { TenantPolicy } from './vendored/core/index';
import type { Policy } from './vendored/protocol/index';

/** Everything the seam needs from the run; none of it is caller-chosen. */
export interface HauxRunContext {
  executionId: string;
  tool: Tool;
  input: Record<string, unknown>;
  assistantId?: string;
  tenantId?: string;
}

/**
 * The tenant id from the run's context record — typed as unknown by the
 * executor core, so the seam narrows it rather than trusting it.
 */
export function tenantIdFromContext(context?: Record<string, unknown>): string | undefined {
  return typeof context?.tenantId === 'string' ? context.tenantId : undefined;
}

/** The tenant's Haux policies, resolved once per process. */
export interface HauxPolicySources {
  tenantPolicy: TenantPolicy | null;
  hauxPolicy: Policy | null;
}

/**
 * The process-level policy sources. stage7 ships no tenant policy store —
 * the shipped defaults govern (escalation tier `high`, M6 cap `medium`,
 * shadow mode on). A deployment narrows them by setting these before the
 * first run; the sources are read at call time, never cached, so a change
 * applies to the next run without a restart.
 */
const policySources: HauxPolicySources = { tenantPolicy: null, hauxPolicy: null };

export function setHauxPolicySources(next: HauxPolicySources): void {
  policySources.tenantPolicy = next.tenantPolicy;
  policySources.hauxPolicy = next.hauxPolicy;
}

export function getHauxPolicySources(): HauxPolicySources {
  return policySources;
}

/**
 * Record one run's Haux proposal. Fire-and-forget; never throws, never
 * rejects. Returns the host verdict so the caller can trace the label
 * alongside the run's own outcome.
 */
export function recordHauxProposal(ctx: HauxRunContext): HostVerdict | null {
  try {
    const verdict = decideRun({
      tool: ctx.tool,
      runInput: ctx.input,
      actor: stage7AgentActor(ctx.assistantId),
      tenantId: ctx.tenantId || HAUX_DEFAULT_TENANT_ID,
      executionId: ctx.executionId,
      tenantPolicy: policySources.tenantPolicy,
      hauxPolicy: policySources.hauxPolicy,
      now: new Date(),
    });
    const proposal = buildActionProposal({
      executionId: ctx.executionId,
      tool: ctx.tool,
      runInput: ctx.input,
      actor: stage7AgentActor(ctx.assistantId),
      tenantId: ctx.tenantId || HAUX_DEFAULT_TENANT_ID,
      enforcement: verdict.enforcement,
      now: new Date(),
    });
    storeHauxProposal({
      executionId: ctx.executionId,
      recordedAt: proposal.timestamp,
      proposal,
    });
    return verdict;
  } catch (err) {
    logger.warn(
      { executionId: ctx.executionId, err: err instanceof Error ? err.message : String(err) },
      'Haux proposal build failed',
    );
    return null;
  }
}
