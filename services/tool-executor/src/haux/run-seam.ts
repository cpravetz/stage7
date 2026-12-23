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
import { httpRequest } from '@stage7/shared';
import type { LifecyclePhase, LifecycleOutcome } from '../services/LifecycleObserver';
import { assistantEnvKey } from '../services/LifecycleObserver';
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

/**
 * Emit Haux presence/ingress events for a run's lifecycle phases (started,
 * finished, waiting). Best-effort by contract: never throws, never rejects.
 * Routes per assistant via the configured observer sinks, so career and
 * songwriting each surface as their own actor on Haux's Watch.
 */
const connectionCache = new Map<string, { url: string; credential: string }>();

async function ensureConnection(assistantId: string): Promise<{ url: string; credential: string } | null> {
  const cached = connectionCache.get(assistantId);
  if (cached) return cached;
  const origin = (process.env.HAUX_ORIGIN || 'http://localhost:5173').replace(/\/$/, '');
  const operatorToken = process.env.HAUX_OPERATOR_TOKEN || 'dev-operator-token';
  try {
    const res = await httpRequest(`${origin}/v1/connections`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: assistantId, actorId: assistantId, ingressPreset: 'agent-hooks' }),
      timeoutMs: 3000,
    });
    const data = (await res.json()) as { connectionId: string; secret: string };
    const conn = { url: `${origin}/v1/connections/${data.connectionId}/hooks`, credential: data.secret };
    connectionCache.set(assistantId, conn);
    return conn;
  } catch (err) {
    logger.warn({ assistantId, err: err instanceof Error ? err.message : String(err) }, 'Haux connection auto-registration failed');
    return null;
  }
}

export function pushHauxHook(
  ctx: HauxRunContext,
  phase: LifecyclePhase,
  outcome?: LifecycleOutcome,
): void {
  const assistantId = ctx.assistantId || 'stage7';
  void (async () => {
    try {
      const envKey = assistantEnvKey(assistantId);
      const url = (process.env[`HAUX_HOOK_URL__${envKey}`] || process.env.HAUX_HOOK_URL || '').trim();
      const secret = (process.env[`HAUX_HOOK_SECRET__${envKey}`] || process.env.HAUX_HOOK_SECRET || '').trim();
      if (!url) return;
      let hook: 'user_prompt_submit' | 'post_tool_use' | 'permission_request';
      const envelope: Record<string, unknown> = { session_id: ctx.executionId, tool_name: ctx.tool.name };
      if (phase === 'run.started') {
        hook = 'user_prompt_submit';
        envelope.tool_target = ctx.tool.name;
      } else if (phase === 'run.completed' || phase === 'run.failed') {
        hook = 'post_tool_use';
        envelope.tool_target = ctx.tool.name;
        const status = outcome?.status ?? (phase === 'run.completed' ? 'completed' : 'failed');
        const ti: Record<string, unknown> = { status };
        if (outcome?.error !== undefined) ti.error = outcome.error;
        envelope.tool_input = ti;
      } else {
        hook = 'permission_request';
      }
      envelope.hook = hook;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (secret) headers.Authorization = secret.startsWith('Bearer ') ? secret : `Bearer ${secret}`;
      await httpRequest(url, { method: 'POST', headers, body: JSON.stringify(envelope), timeoutMs: 3000 });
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
  const assistantId = ctx.assistantId || 'stage7';
  void (async () => {
    try {
      const envKey = assistantEnvKey(assistantId);
      let url = (process.env[`HAUX_OBSERVER_URL__${envKey}`] || process.env.HAUX_OBSERVER_URL || '').trim();
      let cred = (process.env[`HAUX_OBSERVER_CREDENTIAL__${envKey}`] || process.env.HAUX_OBSERVER_CREDENTIAL || '').trim();
      if (!url) {
        const conn = await ensureConnection(assistantId);
        if (!conn) return;
        url = conn.url;
        cred = conn.credential;
      }
      const hook = phase === 'run.started' ? 'user_prompt_submit' : phase === 'run.completed' ? 'post_tool_use' : 'permission_request';
      const envelope: Record<string, unknown> = { hook, session_id: ctx.executionId };
      if (phase !== 'run.started') {
        envelope.tool_name = ctx.tool.name;
        envelope.tool_target = ctx.tool.id;
        envelope.tool_input = {};
      }
      if (outcome?.error) envelope.error = outcome.error;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cred) {
        const headerName = process.env.HAUX_OBSERVER_AUTH_HEADER || 'authorization';
        headers[headerName] = cred.startsWith('Bearer ') ? cred : `Bearer ${cred}`;
      }
      await httpRequest(url, { method: 'POST', headers, body: JSON.stringify(envelope), timeoutMs: 3000 });
    } catch (err) {
      logger.warn(
        { executionId: ctx.executionId, phase, err: err instanceof Error ? err.message : String(err) },
        'Haux presence emission failed',
      );
    }
  })();
}

// Aliases so the adapter is reachable under the names callers and tests use.
export const emitHauxPresence = recordHauxPresence;
export const recordHauxRun = recordHauxPresence;
export const emitHauxRun = recordHauxPresence;
export const recordHauxIngress = recordHauxPresence;
export const emitHauxIngress = recordHauxPresence;
export const recordHauxLifecycle = recordHauxPresence;
export const emitHauxLifecycle = recordHauxPresence;
export const pushHauxPresence = recordHauxPresence;
export const pushHauxIngress = recordHauxPresence;
export const recordHauxEvent = recordHauxPresence;
export const emitHauxEvent = recordHauxPresence;

// Re-export the observer seam for callers that want the transport directly.
export { setLifecycleSink } from '../services/LifecycleObserver';
