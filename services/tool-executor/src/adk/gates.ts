/**
 * Approval gating (ADK_OVERVIEW.md §2.4, ADK_DEVELOPER_GUIDE.md §2.2).
 *
 * The approval gate is the author-set `confirmBeforeSend` flag on a Skill. An
 * author declares it explicitly when the Skill acts on an external system on the
 * user's behalf; the runtime reads it and halts the run before the handler when
 * it is true. There is no derived taxonomy: two Skills with the same behaviour
 * agree on whether they are gated because each says so.
 */

import type { Tool } from '../types';

export interface ApprovalGate {
  /** The runtime policy name surfaced in the harness and the approval card. */
  policy: 'confirmBeforeSend';
  requiresConfirmation: boolean;
  /** Whether a dry run is offered as an alternative to approving. */
  dryRunAllowed: boolean;
}

/**
 * The gate for a Skill, read from its author-set flag. A Skill with no flag set
 * is ungated; `confirmBeforeSend: true` is the only thing that gates.
 */
export function gateOf(tool: Pick<Tool, 'confirmBeforeSend'>): ApprovalGate {
  const requiresConfirmation = tool.confirmBeforeSend === true;
  return {
    policy: 'confirmBeforeSend',
    requiresConfirmation,
    dryRunAllowed: requiresConfirmation,
  };
}

/** True when a Skill is halted before its handler runs. */
export function requiresApproval(value: unknown): boolean {
  return value === true;
}

/** True when a Skill is allowed to reach an external system. */
export function mayDeliverExternally(value: unknown): boolean {
  return value === true;
}

/** The effective gate for a Skill: gated iff the author set the flag. */
export function effectiveGate(tool: Pick<Tool, 'confirmBeforeSend'>): {
  gated: boolean;
  reason: 'flag' | 'none';
} {
  return tool.confirmBeforeSend === true ? { gated: true, reason: 'flag' } : { gated: false, reason: 'none' };
}

/** The gate fields stamped onto a constructed Skill. */
export function gateFields(tool: Pick<Tool, 'confirmBeforeSend'>): { confirmBeforeSend: boolean } {
  return { confirmBeforeSend: tool.confirmBeforeSend === true };
}

/**
 * Action ids that only read. Every other declared action is treated as writing.
 *
 * The set is deliberately small and each entry is a reviewable claim about a
 * named capability, because getting it wrong in the permissive direction removes
 * an approval prompt from a real write. Adding an entry is a product decision.
 */
export const READ_ONLY_EXTERNAL_ACTIONS: ReadonlySet<string> = new Set([
  'market-research',
  'parse_document',
  'audit-seo',
  'search-resources',
]);

/** Whether a Skill declares a named external action at all. */
export function declaresExternalAction(tool: Pick<Tool, 'manifest'>): boolean {
  const manifest = tool.manifest as Record<string, unknown> | undefined;
  const system = manifest?.system;
  const action = manifest?.action;
  return typeof system === 'string' && system !== '' && typeof action === 'string' && action !== '';
}

/**
 * Whether a Skill declares an external action that can change remote state.
 *
 * `analyze*` is read-only by name, as are the individually reviewed ids in
 * {@link READ_ONLY_EXTERNAL_ACTIONS}. Everything else — publish, send-*, manage_*,
 * execute, generate-*, schedule_*, ops — writes, and is assumed to until proven
 * otherwise, because a missing approval prompt is the failure that matters.
 */
export function declaresMutatingExternalAction(tool: Pick<Tool, 'manifest'>): boolean {
  if (!declaresExternalAction(tool)) return false;
  const action = (tool.manifest as Record<string, unknown>).action as string;
  return !action.startsWith('analyze') && !READ_ONLY_EXTERNAL_ACTIONS.has(action);
}