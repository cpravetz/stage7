/**
 * The Haux hook envelope builder — the wire contract stage7 posts, one
 * envelope per run phase.
 *
 * This is the v0.11 amendment contract (haux OD-53 D1): haux's hook route
 * reads `actor` and `occurredAt` whenever they are present and well-formed,
 * on any negotiated version, and `tool_input {status:'waiting', reason}` on
 * a permission_request becomes the observed wait's reason text. All fields
 * are additive — a pre-amendment haux parses the envelope unchanged.
 *
 * Pure module: no I/O, no env reads, no clock. The builder omits a field
 * when its source supplied nothing — every field it emits has a real
 * producing source in stage7, never a placeholder.
 */

/** The hook kinds stage7 emits, within the documented agent-hooks vocabulary. */
export type HauxHookKind = 'user_prompt_submit' | 'post_tool_use' | 'stop' | 'permission_request';

/**
 * The flat hook envelope. `hook` is required; every other field is optional
 * and read only where haux's mapping names it. `session_id` carries the
 * stage7 executionId, so a run's observed task and its finish derive from
 * one host session. `actor` names the assistant that emitted the event —
 * one connection may carry many.
 */
export interface HauxHookEnvelope {
  hook: HauxHookKind;
  session_id: string;
  /**
   * The event's own assistant, when the run carries an assistant id. Omitted
   * when absent — haux then stamps connection-derived identity (the v0.11
   * amendment's documented absent-actor path). `name` is present only when a
   * registry display name exists — never invented from the raw id.
   */
  actor?: { id: string; name?: string };
  /** RFC3339 — when the event really happened (here: the emission clock). */
  occurredAt: string;
  tool_name?: string;
  tool_target?: string;
  tool_input?: unknown;
  /** stop only — the turn ended in failure; drives haux's Failed overlay. */
  failure?: boolean;
}

export interface HookEnvelopeInput {
  hook: HauxHookKind;
  sessionId: string;
  /** The run's assistant id, when one exists. Absent → the envelope omits `actor`. */
  actorId?: string;
  /** The assistant's registry display name, when one is known. */
  actorName?: string;
  occurredAt: string;
  toolName?: string;
  toolTarget?: string;
  toolInput?: unknown;
  failure?: boolean;
}

/** Pure rule: assemble the envelope, omitting fields with no source. */
export function buildHookEnvelope(input: HookEnvelopeInput): HauxHookEnvelope {
  const envelope: HauxHookEnvelope = {
    hook: input.hook,
    session_id: input.sessionId,
    occurredAt: input.occurredAt,
  };
  if (input.actorId !== undefined) {
    envelope.actor =
      input.actorName !== undefined && input.actorName !== ''
        ? { id: input.actorId, name: input.actorName }
        : { id: input.actorId };
  }
  if (input.toolName !== undefined) envelope.tool_name = input.toolName;
  if (input.toolTarget !== undefined) envelope.tool_target = input.toolTarget;
  if (input.toolInput !== undefined) envelope.tool_input = input.toolInput;
  if (input.failure !== undefined) envelope.failure = input.failure;
  return envelope;
}
