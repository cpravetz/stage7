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
 *
 * ─── Emission (D4, OD-53) ─────────────────────────────────────────────
 *
 * This module is stage7's ONLY Haux emission path — one POST per run
 * phase, shaped by `hook-envelope.ts` within the documented hook
 * vocabulary plus the v0.11 amendment (per-event `actor`, `occurredAt`,
 * wait reason text). The former second path — the observer-side duplicate
 * envelope this file once posted to `HAUX_OBSERVER_URL`, and the
 * LifecycleObserver adapter behind it — is retired; envelopes from the
 * two no longer diverge on `tool_target`/`tool_input` semantics, and a
 * failed run reaches haux as `stop {failure: true}`, which drives the
 * Watch's Failed overlay instead of a bare disclosure.
 *
 * Topology: ONE backend connection carries every assistant. Each
 * envelope names its own assistant via `actor {id, name}` — the display
 * name comes from the assistant registry (`assistant-names.ts`), the
 * raw id only when no registry name exists, and the field is omitted
 * entirely when a run carries no assistant id (haux then stamps
 * connection-derived identity). Connection auto-registration
 * (`ensureConnection`, one connection per assistant) is retired with the
 * per-assistant topology it served; the backend connection and its hook
 * URL/secret are operator-configured (HAUX_HOOK_URL / HAUX_HOOK_SECRET).
 */

import type { Tool } from '../types';
import logger from '../utils/logger';
import { storeHauxProposal } from './proposal-store';
import { httpRequest } from '@stage7/shared';
import { assistantDisplayName } from './assistant-names';
import { hauxConnectionForTenant } from './tenant-config';
import { buildHookEnvelope, type HauxHookKind } from './hook-envelope';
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

/** The run lifecycle phases stage7 models (the seam's own vocabulary). */
export type LifecyclePhase = 'run.started' | 'run.completed' | 'run.failed' | 'run.aborted';

/** The finish outcome a phase may carry: status plus an optional reason. */
export interface LifecycleOutcome {
  status: 'completed' | 'failed' | 'aborted';
  error?: string;
}

/** Pure phase→hook mapping: the one emission vocabulary. */
function hookForPhase(phase: LifecyclePhase): HauxHookKind {
  switch (phase) {
    case 'run.started':
      return 'user_prompt_submit';
    case 'run.completed':
      return 'post_tool_use';
    case 'run.failed':
      // v0.11 cutover: a failed run feeds haux's failure fold (Failed
      // overlay, failureCount) via `stop {failure: true}`, not a
      // post_tool_use disclosure.
      return 'stop';
    case 'run.aborted':
      return 'permission_request';
  }
}

/** Pure rule: does this phase carry a terminal tool_input status? */
function statusForPhase(phase: LifecyclePhase): 'completed' | 'failed' | undefined {
  if (phase === 'run.completed') return 'completed';
  if (phase === 'run.failed') return 'failed';
  return undefined;
}

/**
 * Emit Haux presence/ingress events for a run's lifecycle phases (started,
 * finished, waiting). Best-effort by contract: never throws, never rejects.
 *
 * One envelope per phase, posted once — to the run tenant's configured
 * connection (per-tenant settings first, `HAUX_HOOK_URL` with
 * `HAUX_HOOK_SECRET` as its Bearer credential second; OD-54 D2). Every
 * envelope names its assistant (`actor`); the run phase maps onto the
 * documented hook vocabulary (`hookForPhase`), and an aborted run carries its
 * wait reason when the registry or the abort text supplies one. No connection
 * resolved → silent no-op, exactly the disabled contract.
 */
export function pushHauxHook(
  ctx: HauxRunContext,
  phase: LifecyclePhase,
  outcome?: LifecycleOutcome,
): void {
  const actorId = ctx.assistantId;
  const actorName = assistantDisplayName(ctx.assistantId);
  const envelope = buildHookEnvelope({
    hook: hookForPhase(phase),
    sessionId: ctx.executionId,
    actorId,
    actorName,
    occurredAt: new Date().toISOString(),
    toolName: ctx.tool.name,
    toolTarget: ctx.tool.name,
    toolInput:
      phase === 'run.completed' || phase === 'run.failed'
        ? {
            status: outcome?.status ?? statusForPhase(phase),
            ...(outcome?.error !== undefined ? { error: outcome.error } : {}),
          }
        : phase === 'run.aborted'
          ? { status: 'waiting', ...(outcome?.error !== undefined ? { reason: outcome.error } : {}) }
          : undefined,
    failure: phase === 'run.failed' ? true : undefined,
  });
  void (async () => {
    try {
      // Resolution lives inside the fire-and-forget IIFE: the per-tenant
      // lookup (settings document + vault decrypt) is async, and the seam
      // itself stays sync-void. A resolution failure is warn-and-skip inside
      // hauxConnectionForTenant — the null result is the disabled contract.
      const conn = await hauxConnectionForTenant(ctx.tenantId);
      if (!conn) return;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (conn.credential) {
        headers.Authorization = conn.credential.startsWith('Bearer ')
          ? conn.credential
          : `Bearer ${conn.credential}`;
      }
      await httpRequest(conn.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(envelope),
        timeoutMs: 3000,
      });
    } catch (err) {
      logger.warn(
        { executionId: ctx.executionId, phase, err: err instanceof Error ? err.message : String(err) },
        'Haux hook push failed',
      );
    }
  })();
}

export function recordHauxPresence(
  phase: LifecyclePhase,
  ctx: HauxRunContext,
  outcome?: LifecycleOutcome,
): void {
  pushHauxHook(ctx, phase, outcome);
}

// The retired paths' names fail loudly instead of silently diverging:
// there is exactly one emission path now.
export function emitLifecycle(): never {
  throw new Error('emitLifecycle was retired (OD-53 D4): recordHauxPresence is the only Haux emission path');
}
export function ensureConnection(): never {
  throw new Error('ensureConnection was retired (OD-53 D4): one operator-configured connection (HAUX_HOOK_URL) carries every assistant');
}
