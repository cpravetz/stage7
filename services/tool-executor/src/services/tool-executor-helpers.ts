import { createContextPolicy } from '../adk';

/**
 * The `awaiting-input` result kind a run emits when it needs a human answer
 * (OD-35 D6). Anything else — including a failed run — is not a checkpoint.
 *
 * A code tool's envelope reaches the executor as the sandbox's raw stdout
 * string under `output`, and the factory wrapper re-emits a handler's returned
 * envelope, so stdout can hold more than one JSON line: scan from the end and
 * take the last line that is an awaiting-input envelope.
 */
export function extractAwaitingInput(output: unknown): { question: string; inputField: string } | undefined {
  if (output === null || output === undefined) return undefined;

  // The sandbox result wraps stdout as a string under `output`.
  if (typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if (typeof record.output === 'string') {
      return extractAwaitingInput(record.output);
    }
    return awaitingInputFromEnvelope(record);
  }

  if (typeof output !== 'string') return undefined;
  const lines = output.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{')) continue;
    try {
      const found = awaitingInputFromEnvelope(JSON.parse(line));
      if (found) return found;
    } catch {
      // Not JSON — keep scanning backwards.
    }
  }
  return undefined;
}

export function awaitingInputFromEnvelope(value: unknown): { question: string; inputField: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as { status?: unknown; awaitingInput?: unknown };
  if (record.status !== 'awaiting-input' || typeof record.awaitingInput !== 'object' || record.awaitingInput === null) {
    return undefined;
  }
  const detail = record.awaitingInput as { question?: unknown; inputField?: unknown };
  return {
    question: typeof detail.question === 'string' ? detail.question : '',
    inputField: typeof detail.inputField === 'string' && detail.inputField.trim() ? detail.inputField.trim() : 'userAnswer',
  };
}

/**
 * Object-continuity keys, expressed as an ADK context policy so the guard and
 * the policy cannot drift apart.
 *
 * The key list is the executor's own deliberately narrow set. The policy's
 * broader default also contains keys that name an action rather than a product
 * object, so adopting it wholesale would make unrelated skills look like a
 * cross-object handoff. Adding a key here widens what counts as the same
 * object, so treat it as a governance change.
 */
export const CONTEXT_POLICY = createContextPolicy({
  objectKeys: [
    'patient', 'patientId', 'jobId', 'campaign', 'campaignId', 'ticket', 'ticketId',
    'case', 'matter', 'lead', 'opportunity', 'event', 'eventId',
  ],
});
export const CONTEXT_KEYS = CONTEXT_POLICY.objectKeys;

/**
 * Normalizes a non-skill callee's payload into the `{ success, data }` envelope
 * that every skill already reads off `__execute_tool`.
 *
 * A skill callee emits its own JSON, so the bridge hands that back verbatim and
 * `success`/`data` are present. Every OTHER callee type returns its raw payload
 * instead, and none of them carry a `success` key:
 *
 *   - `reasoning` -> `{ summary, _raw, _model, _provider, _tokensUsed }`
 *   - `native`    -> `{ ...data, durationMs }`, with `success` deliberately
 *                    stripped by dispatch, or `{ error }` on failure
 *   - `openapi`   -> `{ status, data }`
 *   - `mcp`       -> `{ content, isError }`, or `{ error }` on failure
 *
 * So a skill that delegated to one of those and checked `result.success` saw
 * `undefined`, judged the call FAILED, and fell through to a redundant fallback
 * or reported the callee as offline. That is how four successful brain calls
 * were logged as a dead brain. The raw fields are spread through untouched, so
 * callers reading them directly (e.g. `search_web`'s `results`) keep working, and
 * existing keys are never clobbered.
 */
export function normalizeNestedPayload(output: unknown): Record<string, unknown> {
  const raw: Record<string, unknown> = output && typeof output === 'object' && !Array.isArray(output)
    ? (output as Record<string, unknown>)
    : {};
  // Already an envelope (a code skill that emitted one, or a payload that
  // carries its own success flag): pass it through untouched.
  if ('success' in raw) return raw;
  const nestedError = (raw as { output?: { error?: unknown } })?.output?.error;
  const failed = raw.isError === true || (raw.error !== undefined && raw.error !== null && raw.error !== '') || (nestedError !== undefined && nestedError !== null && String(nestedError) !== '');
  return {
    ...raw,
    success: !failed,
    // Preserve an HTTP status (openapi) rather than overwriting it with a
    // lifecycle word; only supply a status when the callee did not.
    status: 'status' in raw ? raw.status : (failed ? 'failed' : 'ok'),
    data: 'data' in raw ? raw.data : raw,
    error: raw.error !== undefined ? raw.error : (nestedError !== undefined ? String(nestedError) : null),
  };
}
