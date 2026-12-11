/**
 * Typed cross-assistant handoff contracts (OD-35 D5).
 *
 * Today every payload crosses an assistant boundary whole: whoever subscribes
 * to an event, or is handed a delegation, sees the producer's full output.
 * That couples the consumer to fields the producer never promised. A contract
 * is the opt-in fix: the sending assistant declares exactly which top-level
 * keys cross the boundary, and the runtime projects the payload to that list
 * where the handoff happens — event fan-out and nested delegation.
 *
 * Opt-in by construction: no contract means no projection, so today's behavior
 * is unchanged until an assistant declares one.
 */

import logger from '../utils/logger';

export interface HandoffContract {
  /** The sending assistant's id. */
  fromAssistant: string;
  /** The receiving assistant's id. */
  toAssistant: string;
  /**
   * The top-level payload keys allowed across the boundary. A key the producer
   * does not emit is a contract violation the runtime reports; a key it emits
   * but the contract does not list never crosses.
   */
  projection: readonly string[];
}

/** Keyed `from->to`; one contract per pair. */
const contracts = new Map<string, HandoffContract>();

function contractKey(fromAssistant: string, toAssistant: string): string {
  return `${fromAssistant}->${toAssistant}`;
}

/** Declares how one assistant hands off to another. Re-registering replaces. */
export function registerHandoffContract(contract: HandoffContract): void {
  const key = contractKey(contract.fromAssistant, contract.toAssistant);
  contracts.set(key, contract);
}

export function handoffContractFor(fromAssistant: string, toAssistant: string): HandoffContract | undefined {
  return contracts.get(contractKey(fromAssistant, toAssistant));
}

/** Test seam: drops every declared contract. */
export function clearHandoffContracts(): void {
  contracts.clear();
}

export interface HandoffProjectionResult {
  /** Whether a contract applied (false means the payload crosses untouched). */
  applied: boolean;
  payload: unknown;
  /** Declared keys the sending payload did not carry — the contract's half-broken promises. */
  missing: string[];
}

/**
 * Projects a payload through a contract. Pure: no registry read, no logging —
 * callers decide what a `missing` key means for their path.
 */
export function projectHandoffPayload(
  contract: HandoffContract | undefined,
  payload: unknown,
): HandoffProjectionResult {
  if (!contract) return { applied: false, payload, missing: [] };
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    // A non-object payload has no keys to project; every declared key is missing.
    return { applied: true, payload: {}, missing: [...contract.projection] };
  }
  const source = payload as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const key of contract.projection) {
    if (key in source) projected[key] = source[key];
    else missing.push(key);
  }
  return { applied: true, payload: projected, missing };
}

/**
 * The projection a cross-assistant handoff should travel on, with the
 * contract's missing keys reported. The shared logging point for both wiring
 * sites (event fan-out and delegation), so a broken contract is named once,
 * the same way, wherever it breaks.
 */
export function projectHandoff(
  fromAssistant: string,
  toAssistant: string,
  payload: unknown,
): { payload: unknown; projected: boolean } {
  const contract = handoffContractFor(fromAssistant, toAssistant);
  if (!contract) return { payload, projected: false };
  const result = projectHandoffPayload(contract, payload);
  if (result.missing.length > 0) {
    logger.warn(
      { fromAssistant, toAssistant, missing: result.missing },
      'Handoff contract declares keys the sending payload does not carry',
    );
  }
  return { payload: result.payload, projected: true };
}
