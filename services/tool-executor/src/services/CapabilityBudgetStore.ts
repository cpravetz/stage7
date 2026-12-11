/**
 * Capability budgets for runtime-compiled skills (OD-35 D4).
 *
 * A skill the mission compiler produced is code nobody reviewed line by line,
 * so it runs under a budget, not a blanket grant: the budget records which
 * external hosts the skill may reach, which store scopes it may read and
 * write, and when the permission lapses. Budgets persist beside the
 * ToolGrantStore (same conventions, adjacent file) and ride the same promotion
 * workflow grants do — the compiler creates one in `generated`, and a review
 * promotes it to `reviewed` with its constraints filled in. Dispatch refuses
 * anything else.
 *
 * Host allowlists bind native and MCP dispatch only: a compiled code skill
 * executes in the bwrap sandbox with `--unshare-net`, so its network is already
 * off and there is no host to check.
 */

import { randomUUID } from 'crypto';
import logger from '../utils/logger';
import { JSONStore } from './ToolGrantStore';
import type { Tool } from '../types';

export type CapabilityBudgetStatus = 'generated' | 'reviewed' | 'revoked';

export interface CapabilityBudget {
  id: string;
  toolId: string;
  toolName: string;
  status: CapabilityBudgetStatus;
  /** External hosts this skill may reach. Bind native/MCP dispatch only. */
  allowedHosts: string[];
  /** Store scopes (canonical keys) the skill may read and write. */
  readWriteScopes: string[];
  createdAt: Date;
  createdBy: string;
  /** TTL: when set, dispatch refuses after this instant. */
  expiresAt?: Date;
  promotedAt?: Date;
  promotedBy?: string;
  revokedAt?: Date;
  revokedBy?: string;
}

function isBudget(value: unknown): value is CapabilityBudget & {
  createdAt: string;
  expiresAt?: string;
  promotedAt?: string;
  revokedAt?: string;
} {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as { id?: unknown; toolId?: unknown; status?: unknown; createdAt?: unknown };
  return (
    typeof c.id === 'string' &&
    typeof c.toolId === 'string' &&
    typeof c.status === 'string' &&
    typeof c.createdAt === 'string'
  );
}

function reviveBudget(raw: CapabilityBudget & {
  createdAt: string;
  expiresAt?: string;
  promotedAt?: string;
  revokedAt?: string;
}): CapabilityBudget {
  return {
    ...raw,
    createdAt: new Date(raw.createdAt),
    expiresAt: raw.expiresAt ? new Date(raw.expiresAt) : undefined,
    promotedAt: raw.promotedAt ? new Date(raw.promotedAt) : undefined,
    revokedAt: raw.revokedAt ? new Date(raw.revokedAt) : undefined,
  };
}

/** The default TTL a generated budget carries until review tightens it. */
export const DEFAULT_BUDGET_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function createCapabilityBudgetStore(): CapabilityBudgetStore {
  return new CapabilityBudgetStore(process.env.TOOL_BUDGET_STORE_DIR || process.env.TOOL_GRANT_STORE_DIR || '/tmp/stage7-tool-grants');
}

export class CapabilityBudgetStore {
  private readonly store;

  constructor(dir = process.env.TOOL_BUDGET_STORE_DIR || '/tmp/stage7-tool-grants') {
    this.store = new JSONStore<CapabilityBudget>(dir, 'capability-budgets.json', isBudget, reviveBudget);
  }

  save(budget: CapabilityBudget): void {
    this.store.save(budget);
  }

  get(budgetId: string): CapabilityBudget | undefined {
    return this.store.loadAll().find((b) => b.id === budgetId);
  }

  /** The most recent budget for a tool id (the one dispatch consults). */
  latestForTool(toolId: string): CapabilityBudget | undefined {
    return this.store
      .loadAll()
      .filter((b) => b.toolId === toolId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  }

  list(): CapabilityBudget[] {
    return this.store.loadAll();
  }

  /** Creates the budget a compile produces: generated, unreviewed, default TTL. */
  createGenerated(input: {
    toolId: string;
    toolName: string;
    createdBy: string;
    allowedHosts?: string[];
    readWriteScopes?: string[];
    ttlMs?: number;
  }): CapabilityBudget {
    const budget: CapabilityBudget = {
      id: `budget_${randomUUID()}`,
      toolId: input.toolId,
      toolName: input.toolName,
      status: 'generated',
      allowedHosts: input.allowedHosts ?? [],
      readWriteScopes: input.readWriteScopes ?? [],
      createdAt: new Date(),
      createdBy: input.createdBy,
      expiresAt: new Date(Date.now() + (input.ttlMs ?? DEFAULT_BUDGET_TTL_MS)),
    };
    this.save(budget);
    return budget;
  }

  /**
   * The promotion step of the workflow: generated → reviewed, applying the
   * constraints the review settled on. Returns null when the budget is not in
   * the generated state.
   */
  promote(budgetId: string, input: {
    reviewedBy: string;
    allowedHosts?: string[];
    readWriteScopes?: string[];
    ttlMs?: number;
  }): CapabilityBudget | null {
    const budget = this.get(budgetId);
    if (!budget || budget.status !== 'generated') return null;
    budget.status = 'reviewed';
    budget.promotedAt = new Date();
    budget.promotedBy = input.reviewedBy;
    if (input.allowedHosts) budget.allowedHosts = [...input.allowedHosts];
    if (input.readWriteScopes) budget.readWriteScopes = [...input.readWriteScopes];
    if (input.ttlMs !== undefined) budget.expiresAt = new Date(Date.now() + input.ttlMs);
    this.save(budget);
    return budget;
  }

  revoke(budgetId: string, revokedBy: string): boolean {
    const budget = this.get(budgetId);
    if (!budget || budget.status === 'revoked') return false;
    budget.status = 'revoked';
    budget.revokedAt = new Date();
    budget.revokedBy = revokedBy;
    this.save(budget);
    return true;
  }
}

/**
 * The dispatch gate (OD-35 D4): why a budget refuses this run, or null when the
 * run may proceed. Pure — the store stays out of it — so the refusal table is
 * testable without any I/O.
 */
export function budgetRefusalReason(
  budget: CapabilityBudget | undefined,
  now: Date,
  host?: string,
  unparseableEndpoint?: string,
): string | null {
  if (!budget) return 'no capability budget on file';
  if (budget.status === 'generated') return 'capability budget is awaiting review (generated, not yet reviewed)';
  if (budget.status === 'revoked') return 'capability budget has been revoked';
  if (budget.status !== 'reviewed') return `capability budget is in an unrecognized state (${budget.status})`;
  if (budget.expiresAt && budget.expiresAt.getTime() <= now.getTime()) return 'capability budget has expired';
  if (budget.allowedHosts.length > 0) {
    // Fail closed: a declared endpoint that is not a valid URL gives the
    // allowlist nothing to compare, so the run is refused rather than waved
    // through an unenforced control.
    if (unparseableEndpoint) {
      return `tool endpoint ${JSON.stringify(unparseableEndpoint)} is not a valid URL, so the capability budget's allowed hosts cannot bind it`;
    }
    if (host && !budget.allowedHosts.includes(host)) {
      return `host ${host} is not in the capability budget's allowed hosts`;
    }
  }
  return null;
}

/**
 * Whether a Tool is a runtime-compiled skill: the compiler stamps its manifest,
 * and only those skills dispatch under a budget. Hand-authored skills are
 * reviewed by the ADK validation pipeline instead.
 */
export function isRuntimeCompiledSkill(tool: Tool): boolean {
  return (tool.manifest as { generatedBy?: string } | undefined)?.generatedBy === 'mission-to-skill-compiler';
}

/**
 * The external host a native/MCP dispatch would reach, from the tool's own
 * config — the only surface an allowlist can bind. Three outcomes:
 *   - `host` — a configured endpoint parsed; the allowlist compares it.
 *   - `unparseable` — an endpoint is declared but is not a valid URL, so no
 *     host can be bound; the dispatch gate refuses (fail closed) rather than
 *     skip the allowlist check.
 *   - neither — no endpoint is configured at all, so there is nothing to
 *     bind (the code-skill sandbox has no network; a native tool without a
 *     configured endpoint has no host to allow).
 */
export interface EndpointHostResolution {
  host?: string;
  unparseable?: string;
}

export function resolveEndpointHost(tool: Tool): EndpointHostResolution {
  const candidates = [
    (tool.externalConfig as { endpoint?: string } | undefined)?.endpoint,
    (tool.manifest as { endpoint?: string } | undefined)?.endpoint,
    (tool.manifest as { baseUrl?: string } | undefined)?.baseUrl,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      return { host: new URL(candidate).host };
    } catch (err) {
      logger.warn({ toolId: tool.id, endpoint: candidate }, 'Tool endpoint is not a valid URL; the host allowlist cannot bind it and dispatch will be refused');
      return { unparseable: candidate };
    }
  }
  return {};
}
