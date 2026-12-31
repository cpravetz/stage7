// Haux backend channel client (v0.13.2 backend contract).
//
// stage7 opens an outbound WebSocket (or SSE fallback) to Haux's channel
// endpoint, receives command frames over it, and posts command results back
// via POST. Haux never calls stage7 webhooks.
//
// The channel is started once a tenant has a configured Haux connection
// (connectionId + secret + origin). It reconnects on disconnect and stops on
// shutdown / connection removal.
//
// `run.start` and `capability.set` are declared; `run.stop`, `run.pause`,
// `run.resume` are rejected with `no handler` until stage7 implements them.

import { WebSocket } from 'ws';
import { httpRequest as postToHaux, Stage7Error } from '@stage7/shared';
import { toolRegistry, executor } from '../utils/sharedInstance';
import logger from '../utils/logger';
import { AGENTS, canonicalAgentId as canonicalAgentIdFromDeclarations, internalToolIds, skillTargetFor } from './agent-declarations';
import { HAUX_DEFAULT_TENANT_ID } from './host-contract';
import { applySettingsToRunInput, validateSettings } from './assistant-settings';
import { declaredCapability, loadAssistantSettings, loadCapabilityState, saveAssistantSettings, saveCapabilityState } from './assistant-settings-store';
import { capabilityConfig, coerceActionInput, validateCapabilitySettings, type HauxAction, type HauxCapability } from './skill-contract';
import type { Tool } from '../types';
import * as http from 'http';
import * as https from 'https';

/** A declared agent, matched to the published BackendDeclaration schema. */
export interface DeclaredAgent {
  id: string;
  name: string;
  purpose: string;
  commands: string[];
  inputSchema?: unknown;
  settingsSchema?: unknown;
  secretFields?: string[];
  /** Canonical skill ids; Haux calls them tools. */
  tools?: string[];
  capabilities?: HauxCapability[];
  actions?: HauxAction[];
  reports: string[];
}

/** The full declaration, matched to the published BackendDeclarationSchema. */
export interface BackendDeclaration {
  displayName: string;
  agents: DeclaredAgent[];
  connectionCommands: string[];
  coverage: 'none' | 'partial' | 'full';
  /** Backend-owned sign-in/sign-out pages Haux may frame; omitted/null when
   * the backend offers none. Never a Haux credential or a forwarded token. */
  userAuth?: { loginUrl: string; logoutUrl?: string } | null;
}

/** The channel's active state. */
interface ChannelState {
  ws: WebSocket | null;
  sseController: AbortController | null;
  mode: 'ws' | 'sse' | null;
  reconnectTimer: NodeJS.Timeout | null;
  commandIds: Set<string>;
  stopped: boolean;
  /** Heartbeat interval handle (WS ping loop); null when not connected. */
  heartbeat: NodeJS.Timeout | null;
  /** Watchdog interval handle (SSE liveness); null when not connected. */
  sseWatchdog: NodeJS.Timeout | null;
  /** Consecutive failed connection attempts, for the backoff delay. */
  reconnectAttempts: number;
  /** Monotonic id of the current connection attempt; stale close/error
   * events from a superseded socket must not kill the live one. */
  generation: number;
  /** The tenant that owns the configured connection; Haux-started runs run
   * under this tenant, not a hard-coded default. */
  tenantId: string;
}

const channel: ChannelState = {
  ws: null,
  sseController: null,
  mode: null,
  reconnectTimer: null,
  commandIds: new Set(),
  stopped: false,
  heartbeat: null,
  sseWatchdog: null,
  reconnectAttempts: 0,
  generation: 0,
  tenantId: HAUX_DEFAULT_TENANT_ID,
};
const tenantsByConnection = new Map<string, string>();

/** Heartbeat cadence: ping every 30s; a peer silent past 10s after a ping is
 * dead (the socket is terminated, which fires close → reconnect). */
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_PONG_TIMEOUT_MS = 10_000;
/** SSE liveness: no bytes for 90s is a dead stream — abort and reconnect. */
const SSE_IDLE_TIMEOUT_MS = 90_000;
/** Reconnect backoff: 1s doubling to a 30s cap, ±20% jitter. */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** Whether the channel is currently connected. */
export function isHauxChannelOpen(): boolean {
  if (channel.ws && channel.ws.readyState === WebSocket.OPEN) return true;
  if (channel.mode === 'sse' && channel.sseController !== null && !channel.sseController.signal.aborted) return true;
  return false;
}

/** Stop and clear both keep-alive timers. */
function clearKeepAlives(): void {
  if (channel.heartbeat) { clearInterval(channel.heartbeat); channel.heartbeat = null; }
  if (channel.sseWatchdog) { clearInterval(channel.sseWatchdog); channel.sseWatchdog = null; }
}

/** Next reconnect delay: exponential with a cap, ±20% jitter so a fleet of
 * restarts does not synchronize its retry storms against a recovering Haux. */
function nextReconnectDelayMs(): number {
  const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** channel.reconnectAttempts);
  const jitter = exp * 0.2 * (Math.random() * 2 - 1);
  return Math.max(RECONNECT_BASE_MS, Math.round(exp + jitter));
}

/** Start the Haux channel for a configured connection. Idempotent. */
export async function startHauxChannel(origin: string, connectionId: string, secret: string, tenantId?: string): Promise<void> {
  stopHauxChannel();
  channel.stopped = false;
  channel.generation += 1;
  channel.tenantId = tenantId || tenantsByConnection.get(connectionId) || channel.tenantId || HAUX_DEFAULT_TENANT_ID;
  tenantsByConnection.set(connectionId, channel.tenantId);
  const channelUrl = channelUrlFor(origin, connectionId, 'channel');
  const sseUrl = channelUrlFor(origin, connectionId, 'events');
  logger.info({ connectionId, origin, tenantId: channel.tenantId }, 'Opening Haux channel');

  // Try WebSocket first, fall back to SSE.
  try {
    await openWebSocket(channelUrl, connectionId, secret);
    return;
  } catch (err) {
    logger.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'WebSocket channel failed, trying SSE');
  }

  try {
    await openSSE(sseUrl, connectionId, secret);
    return;
  } catch (err) {
    logger.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'SSE channel failed');
  }

  scheduleReconnect(origin, connectionId, secret);
}

/** Stop the channel. */
export function stopHauxChannel(): void {
  channel.stopped = true;
  channel.generation += 1;
  clearKeepAlives();
  if (channel.reconnectTimer) {
    clearTimeout(channel.reconnectTimer);
    channel.reconnectTimer = null;
  }
  if (channel.ws) {
    channel.ws.close();
    channel.ws = null;
  }
  if (channel.sseController) {
    channel.sseController.abort();
    channel.sseController = null;
  }
  channel.mode = null;
}

/** Reset the channel state (including dedup cache) for a fresh start.
 * Intended for tests and full re-registration. */
export function resetChannelState(): void {
  channel.stopped = true;
  channel.commandIds.clear();
  tenantsByConnection.clear();
  channel.tenantId = HAUX_DEFAULT_TENANT_ID;
  clearKeepAlives();
  channel.reconnectAttempts = 0;
  if (channel.reconnectTimer) {
    clearTimeout(channel.reconnectTimer);
    channel.reconnectTimer = null;
  }
  if (channel.ws) { channel.ws.close(); channel.ws = null; }
  if (channel.sseController) { channel.sseController.abort(); channel.sseController = null; }
  channel.mode = null;
  channel.stopped = false;
}

/** Build an http/https URL from an origin. */
function httpUrlFor(origin: string, path: string): string {
  return `${origin.replace(/\/+$/, '')}${path}`;
}

/** Build a ws/wss URL from an http/https origin. */
function wsUrlFor(origin: string, path: string): string {
  const base = origin.replace(/\/+$/, '');
  if (base.startsWith('https:')) return `wss://${base.slice(8)}${path}`;
  if (base.startsWith('http:')) return `ws://${base.slice(7)}${path}`;
  return `${base}${path}`;
}

function channelUrlFor(origin: string, connectionId: string, endpoint: 'channel' | 'events'): string {
  const id = encodeURIComponent(connectionId);
  if (endpoint === 'channel') return wsUrlFor(origin, `/v1/connections/${id}/channel`);
  return httpUrlFor(origin, `/v1/connections/${id}/events`);
}

/** Open a WebSocket channel to Haux. */
async function openWebSocket(url: string, connectionId: string, secret: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    channel.ws = ws;
    channel.mode = 'ws';
    // This attempt's generation: close/error events from a socket that has
    // since been superseded (a newer start, or a stop) must not schedule a
    // reconnect that would tear down the live connection.
    const generation = channel.generation;

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('WebSocket open timeout')); }
    }, 10000);

    ws.on('open', () => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(); }
      logger.info({ connectionId }, 'Haux WebSocket channel open');
      // A successful attempt resets the backoff ladder.
      channel.reconnectAttempts = 0;
      // Keep-alive: a protocol-level ping every HEARTBEAT_INTERVAL_MS; a peer
      // that does not answer within HEARTBEAT_PONG_TIMEOUT_MS is dead —
      // terminate so the close event fires and the reconnect path takes over.
      // Half-open sockets otherwise sit OPEN forever and silently drop
      // commands (the "connected but never receives" failure).
      clearKeepAlives();
      let awaitingPong = false;
      let pongTimer: NodeJS.Timeout | null = null;
      channel.heartbeat = setInterval(() => {
        if (channel.ws !== ws || ws.readyState !== WebSocket.OPEN) {
          clearKeepAlives();
          if (pongTimer) { clearTimeout(pongTimer); pongTimer = null; }
          return;
        }
        awaitingPong = true;
        ws.ping();
        pongTimer = setTimeout(() => {
          if (awaitingPong) {
            logger.warn({ connectionId }, 'Haux WebSocket heartbeat unanswered; terminating half-open socket');
            ws.terminate();
          }
        }, HEARTBEAT_PONG_TIMEOUT_MS);
      }, HEARTBEAT_INTERVAL_MS);
      ws.on('pong', () => {
        awaitingPong = false;
        if (pongTimer) { clearTimeout(pongTimer); pongTimer = null; }
      });
    });

    ws.on('message', (data) => {
      try {
        const frame = JSON.parse(data.toString());
        if (frame.kind === 'command' && frame.command) {
          void handleCommand(frame.command, connectionId, secret, originFor(url));
        }
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Unparseable Haux command frame');
      }
    });

    ws.on('close', () => {
      if (generation !== channel.generation) {
        logger.info({ connectionId }, 'Stale Haux WebSocket close ignored (superseded attempt)');
        return;
      }
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error('WebSocket closed before open')); }
      clearKeepAlives();
      channel.ws = null;
      channel.mode = null;
      logger.info({ connectionId }, 'Haux WebSocket channel closed');
      if (!channel.stopped) scheduleReconnectFromOrigin(url, connectionId, secret);
    });

    ws.on('error', (err) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      logger.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'Haux WebSocket error');
    });
  });
}

/** Open an SSE channel to Haux using raw HTTP (Node 22 has no global EventSource). */
async function openSSE(url: string, connectionId: string, secret: string): Promise<void> {
  const parsed = new URL(url);
  const controller = new AbortController();
  channel.sseController = controller;
  channel.mode = 'sse';
  // This attempt's generation — same stale-event rule as the WS path.
  const generation = channel.generation;
  let lastBytesAt = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('SSE open timeout')); }
    }, 10000);

    const options: {
      method: string;
      headers: Record<string, string>;
      signal: AbortSignal;
    } = {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: 'text/event-stream',
      },
      signal: controller.signal,
    };

    const req = parsed.protocol === 'https:' ? https.request(parsed, options) : http.request(parsed, options);

    // Watchdog: a healthy stream carries at least Haux's `retry:` comment at
    // connect (and any frames after); no bytes for SSE_IDLE_TIMEOUT_MS means
    // the TCP connection is dead in a way the response events never report —
    // abort it so the close path schedules the reconnect.
    clearKeepAlives();
    channel.sseWatchdog = setInterval(() => {
      if (generation !== channel.generation || channel.sseController !== controller) {
        clearKeepAlives();
        return;
      }
      if (Date.now() - lastBytesAt > SSE_IDLE_TIMEOUT_MS) {
        logger.warn({ connectionId }, 'Haux SSE stream idle past liveness window; aborting');
        controller.abort();
      }
    }, 15_000);

    let buffer = '';

    req.on('response', (res) => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(); }
      logger.info({ connectionId }, 'Haux SSE channel open');

      res.on('data', (chunk) => {
        lastBytesAt = Date.now();
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            try {
              const frame = JSON.parse(line.slice(6));
                if (frame.kind === 'command' && frame.command) {
                  void handleCommand(frame.command, connectionId, secret, originFor(url));
                }
            } catch (err) {
              logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Unparseable Haux SSE message');
            }
          }
        }
      });

      res.on('close', () => {
        if (generation !== channel.generation) return;
        clearKeepAlives();
        channel.sseController = null;
        channel.mode = null;
        logger.info({ connectionId }, 'Haux SSE channel closed');
        // An abort here is the watchdog's (a real stop bumps generation and
        // short-circuits above), so it must reconnect too.
        if (!channel.stopped) {
          scheduleReconnectFromOrigin(url, connectionId, secret);
        }
      });

      res.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        if (generation !== channel.generation) return;
        clearKeepAlives();
        channel.sseController = null;
        channel.mode = null;
        logger.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'Haux SSE error');
        if (!channel.stopped) {
          scheduleReconnectFromOrigin(url, connectionId, secret);
        }
      });
    });

    req.on('error', (err) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      if (generation !== channel.generation) return;
      clearKeepAlives();
      channel.sseController = null;
      channel.mode = null;
      logger.warn({ connectionId, err: err instanceof Error ? err.message : String(err) }, 'Haux SSE request error');
      if (!channel.stopped) {
        scheduleReconnectFromOrigin(url, connectionId, secret);
      }
    });

    req.end();
  });
}

/** Derive the http(s) origin from a ws/http URL. The command handlers post
 * results back over HTTP, so a ws:// origin derived from the channel URL must
 * be converted back to its http form — a fetch against ws:// fails with a
 * bare 'fetch failed' and the command result is silently lost. */
function originFor(url: string): string {
  try {
    const origin = new URL(url).origin;
    if (origin.startsWith('wss://')) return `https://${origin.slice(6)}`;
    if (origin.startsWith('ws://')) return `http://${origin.slice(5)}`;
    return origin;
  } catch { return ''; }
}

function scheduleReconnectFromOrigin(url: string, connectionId: string, secret: string): void {
  const origin = originFor(url);
  scheduleReconnect(origin, connectionId, secret);
}

function scheduleReconnect(origin: string, connectionId: string, secret: string): void {
  if (channel.reconnectTimer) return;
  const delay = nextReconnectDelayMs();
  channel.reconnectAttempts += 1;
  logger.info({ connectionId, delayMs: delay, attempt: channel.reconnectAttempts }, 'Haux channel reconnect scheduled');
  channel.reconnectTimer = setTimeout(() => {
    channel.reconnectTimer = null;
    void startHauxChannel(origin, connectionId, secret);
  }, delay);
}

/** Handle an inbound command from Haux. */
async function handleCommand(
  command: unknown,
  connectionId: string,
  secret: string,
  origin: string,
): Promise<void> {
  if (!command || typeof command !== 'object') {
    await postResult({ commandId: 'unknown', status: 'rejected', error: 'malformed command' }, connectionId, secret, origin);
    return;
  }

  const c = command as Record<string, unknown>;
  const commandId = typeof c.commandId === 'string' ? c.commandId : undefined;
  const type = typeof c.type === 'string' ? c.type : undefined;
  const agentId = typeof c.agentId === 'string' ? c.agentId : undefined;
  const tenantId = tenantsByConnection.get(connectionId) ?? channel.tenantId;

  if (!commandId || !type) {
    await postResult({ commandId: commandId ?? 'unknown', status: 'rejected', error: 'malformed command' }, connectionId, secret, origin);
    return;
  }

  // Dedup: a redelivery of an already-executed command must not start a second run.
  if (channel.commandIds.has(commandId)) {
    logger.info({ connectionId, commandId, type }, 'Duplicate commandId, ignoring redelivery');
    return;
  }

  // Unknown agent → rejected.
  if (agentId && !agentDeclared(agentId)) {
    channel.commandIds.add(commandId);
    await postResult({ commandId, status: 'rejected', error: 'unknown_agent' }, connectionId, secret, origin);
    return;
  }

  // Settings changes: apply to the assistant's persisted settings document
  // and acknowledge. Everything else except run.start is rejected until it
  // has a handler.
  if (type === 'agent.update') {
    channel.commandIds.add(commandId);
    await postResult({ commandId, status: 'accepted' }, connectionId, secret, origin);
    await applySettingsCommand(commandId, agentId, c.payload, connectionId, secret, origin);
    return;
  }

  if (type === 'capability.set') {
    channel.commandIds.add(commandId);
    await postResult({ commandId, status: 'accepted' }, connectionId, secret, origin);
    await applyCapabilityCommand(commandId, agentId, c.payload, connectionId, secret, origin, tenantId);
    return;
  }

  if (type === 'tool.set') {
    channel.commandIds.add(commandId);
    await postResult({ commandId, status: 'accepted' }, connectionId, secret, origin);
    await applyToolSelection(commandId, agentId, c.payload, connectionId, secret, origin, tenantId);
    return;
  }

  // Only run.start, agent.update, capability.set and tool.set are handled.
  if (type !== 'run.start') {
    channel.commandIds.add(commandId);
    await postResult({ commandId, status: 'rejected', error: 'no handler' }, connectionId, secret, origin);
    return;
  }

  // Mark as seen before executing, so a redelivery during execution is deduped.
  channel.commandIds.add(commandId);

  // Report accepted immediately.
  await postResult({ commandId, status: 'accepted' }, connectionId, secret, origin);

  // Start the real run.
  try {
    const payload = c.payload as Record<string, unknown> | undefined;
    const toolId = typeof payload?.toolId === 'string' ? payload.toolId : undefined;
    const rawInput = payload?.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
      ? payload.input as Record<string, unknown> : {};
    const assistantId = canonicalAgentId(agentId);

    if (!toolId) {
      await postResult({ commandId, status: 'failed', error: 'run.start payload requires toolId' }, connectionId, secret, origin);
      return;
    }

    const declared = assistantId ? AGENTS.find((agent) => agent.id === assistantId) : undefined;
    const capability = declared?.capabilities?.find((entry) => entry.id === toolId);
    const state = assistantId && capability ? loadCapabilityState(tenantId, assistantId, capability.id) : undefined;
    if (state?.enabled === false) {
      await postResult({ commandId, status: 'failed', error: `capability "${toolId}" is disabled` }, connectionId, secret, origin);
      return;
    }
    const registered = toolRegistry.get(toolId);
    const tool = registered && state?.settings ? withCapabilityConfig(registered, state.settings) : registered;
    if (!tool) {
      await postResult({ commandId, status: 'failed', error: `unknown tool: ${toolId}` }, connectionId, secret, origin);
      return;
    }
    const action = declared?.actions?.find((entry) => entry.toolId === toolId || entry.id === toolId);
    const actionInput = coerceActionInput(rawInput, action?.inputSchema);
    const storedSettings = assistantId ? loadAssistantSettings(assistantId) : undefined;
    const target = assistantId ? skillTargetFor(assistantId) : undefined;
    const actionSettings = target === toolId || (assistantId && !declared?.capabilities?.some((entry) => entry.id === toolId)) ? storedSettings : undefined;
    let input = applySettingsToRunInput(assistantId, actionInput, actionSettings);
    if (target === toolId && state?.settings) {
      input = applySettingsToRunInput(assistantId, input, state.settings);
    }

    const executionId = `haux-${commandId}`;
    const outcome = await executor.executeOrRequestCredentials(tool, input, undefined, {
      assistantId,
      executionId,
      idempotencyKey: executionId,
      requestId: executionId,
      // The tenant that owns the connection this command arrived on — a
      // Haux-started run must emit its hook events to THAT tenant's connection,
      // not a hard-coded default (which had no connection configured).
      context: { tenantId },
    });

    if (outcome instanceof Error) {
      await postResult({ commandId, status: 'failed', error: outcome.message }, connectionId, secret, origin);
      return;
    }

    if (outcome.status === 'failed') {
      await postResult({ commandId, status: 'failed', error: outcome.error ?? String(outcome.output?.error), result: outcome }, connectionId, secret, origin);
    } else {
      await postResult({ commandId, status: 'completed', result: outcome }, connectionId, secret, origin);
    }
  } catch (err) {
    await postResult({ commandId, status: 'failed', error: err instanceof Error ? err.message : String(err) }, connectionId, secret, origin);
  }
}

function withCapabilityConfig(tool: Tool, settings: Record<string, unknown>): Tool {
  const config = tool.externalConfig && typeof tool.externalConfig === 'object' ? tool.externalConfig : {};
  return { ...tool, externalConfig: { ...config, ...capabilityConfig(tool, settings) } };
}

async function applyCapabilityCommand(
  commandId: string,
  agentId: string | undefined,
  payload: unknown,
  connectionId: string,
  secret: string,
  origin: string,
  tenantId: string,
): Promise<void> {
  try {
    if (!agentId) throw new Error('capability.set requires an agentId');
    const assistantId = canonicalAgentId(agentId)!;
    const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
    const id = typeof body.capabilityId === 'string' ? body.capabilityId : '';
    const capability = AGENTS.find((agent) => agent.id === assistantId)?.capabilities?.find((entry) => entry.id === id);
    if (!capability) throw new Error(`unknown capability "${id}" for assistant "${agentId}"`);
    if (Object.keys(body).some((key) => !['capabilityId', 'enabled', 'settings'].includes(key))) throw new Error('capability.set accepts only capabilityId, enabled and settings');
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new Error('enabled must be true or false');
    if (body.settings !== undefined && (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings))) throw new Error('settings must be an object');
    if (body.enabled === undefined && body.settings === undefined) throw new Error('capability.set needs enabled or settings');
    const current = loadCapabilityState(tenantId, assistantId, id);
    if (body.settings !== undefined) {
      const outcome = validateCapabilitySettings(capability.settingsSchema, body.settings as Record<string, unknown>);
      if (!outcome.ok) throw new Error(outcome.error);
      current.settings = { ...(current.settings ?? {}), ...outcome.value };
    }
    if (typeof body.enabled === 'boolean') current.enabled = body.enabled;
    saveCapabilityState(tenantId, assistantId, id, current);
    await postResult({ commandId, status: 'completed', result: { capability: { id, ...(current.enabled !== undefined ? { enabled: current.enabled } : {}), ...(current.settings ? { settings: current.settings } : {}) } } }, connectionId, secret, origin);
  } catch (err) {
    await postResult({ commandId, status: 'failed', error: err instanceof Error ? err.message : String(err) }, connectionId, secret, origin);
  }
}

/** Haux calls the canonical skills "tools"; its Tools panel toggles the same state. */
async function applyToolSelection(
  commandId: string,
  agentId: string | undefined,
  payload: unknown,
  connectionId: string,
  secret: string,
  origin: string,
  tenantId: string,
): Promise<void> {
  try {
    if (!agentId) throw new Error('tool.set requires an agentId');
    const assistantId = canonicalAgentId(agentId)!;
    const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
    if (Object.keys(body).some((key) => key !== 'tools') || !Array.isArray(body.tools) || body.tools.some((id) => typeof id !== 'string')) {
      throw new Error('tool.set requires a tools list of skill ids');
    }
    const selected = new Set(body.tools as string[]);
    const capabilities = AGENTS.find((agent) => agent.id === assistantId)?.capabilities ?? [];
    const known = new Set(capabilities.map((capability) => capability.id));
    const internal = new Set(internalToolIds(assistantId));
    const stale = [...selected].filter((id) => internal.has(id) && !known.has(id));
    // Older Haux config records may retain hidden lower-order ids in their selected set.
    if (stale.length && [...selected].some((id) => known.has(id))) {
      logger.warn({ assistantId, toolIds: stale }, 'Ignoring stale lower-order tools in Haux skill selection');
      for (const id of stale) selected.delete(id);
    }
    const unknown = [...selected].filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`unknown skill "${unknown[0]}" for assistant "${agentId}"`);
    for (const capability of capabilities) {
      const current = loadCapabilityState(tenantId, assistantId, capability.id);
      if (current.enabled !== selected.has(capability.id)) {
        saveCapabilityState(tenantId, assistantId, capability.id, { ...current, enabled: selected.has(capability.id) });
      }
    }
    await postResult({ commandId, status: 'completed', result: { tools: [...selected] } }, connectionId, secret, origin);
  } catch (err) {
    await postResult({ commandId, status: 'failed', error: err instanceof Error ? err.message : String(err) }, connectionId, secret, origin);
  }
}

/** Apply a Haux `agent.update` settings change to an assistant's persisted
 * settings document. Values are validated against the assistant's authored
 * schema: an unknown key or wrong-typed value is refused with a named error
 * and never saved. The result reports the settings now in force. */
async function applySettingsCommand(
  commandId: string,
  agentId: string | undefined,
  payload: unknown,
  connectionId: string,
  secret: string,
  origin: string,
): Promise<void> {
  try {
    if (!agentId) {
      await postResult({ commandId, status: 'failed', error: 'agent.update requires an agentId' }, connectionId, secret, origin);
      return;
    }
    const settings = (payload as Record<string, unknown> | undefined)?.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      await postResult({ commandId, status: 'failed', error: 'agent.update payload requires a settings object' }, connectionId, secret, origin);
      return;
    }
    const canonical = canonicalAgentId(agentId)!;
    const outcome = validateSettings(canonical, settings as Record<string, unknown>);
    if (!outcome.ok) {
      await postResult({ commandId, status: 'failed', error: outcome.error }, connectionId, secret, origin);
      return;
    }
    saveAssistantSettings(canonical, outcome.value);
    await postResult({ commandId, status: 'completed', result: { settings: outcome.value } }, connectionId, secret, origin);
  } catch (err) {
    await postResult({ commandId, status: 'failed', error: err instanceof Error ? err.message : String(err) }, connectionId, secret, origin);
  }
}

/** Post a command result back to Haux via POST /v1/connections/:id/channel. */
async function postResult(
  result: Record<string, unknown>,
  connectionId: string,
  secret: string,
  origin: string,
): Promise<void> {
  const url = httpUrlFor(origin, `/v1/connections/${encodeURIComponent(connectionId)}/channel`);
  try {
    await postToHaux(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify(result),
      timeoutMs: 10000,
    });
  } catch (err) {
    logger.warn({ connectionId, commandId: result.commandId, err: err instanceof Error ? err.message : String(err) }, 'Failed to post Haux command result');
  }
}

export function canonicalAgentId(agentId: string | undefined): string | undefined {
  return agentId === undefined ? undefined : canonicalAgentIdFromDeclarations(agentId);
}

/** Check whether an agent id is declared (its canonical id). */
function agentDeclared(agentId: string): boolean {
  const canonical = canonicalAgentId(agentId) ?? agentId;
  return AGENTS.some((a) => a.id === canonical);
}

/** The public origin stage7 is served from, used for the authentication URLs
 * Haux frames. Defaults to the Vite/dev origin; a deployment behind https sets
 * STAGE7_PUBLIC_ORIGIN to its public origin (https outside loopback). */
export const DEFAULT_PUBLIC_ORIGIN = 'http://localhost:8080';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Validate and normalize a public origin: a bare http(s) origin with no path,
 * query, fragment or credentials; https outside loopback (the same rule Haux
 * applies to a backend's login/logout URLs). */
export function normalizePublicOrigin(raw: string): string {
  const value = raw.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Stage7Error(`STAGE7_PUBLIC_ORIGIN must be an absolute origin (e.g. https://stage7.example): ${raw}`, 400);
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Stage7Error('STAGE7_PUBLIC_ORIGIN must be a bare origin with no path, query, fragment or credentials', 400);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new Stage7Error('STAGE7_PUBLIC_ORIGIN must use https outside loopback', 400);
  }
  return value;
}

/** The configured public origin, or the dev default when unset. An invalid
 * value is logged and falls back to the dev origin so a typo cannot take the
 * executor down; the declaration still carries usable auth URLs. */
function configuredPublicOrigin(): string {
  const raw = process.env.STAGE7_PUBLIC_ORIGIN?.trim();
  if (!raw) return DEFAULT_PUBLIC_ORIGIN;
  try {
    return normalizePublicOrigin(raw);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'STAGE7_PUBLIC_ORIGIN is invalid; using the dev origin for Haux auth URLs',
    );
    return DEFAULT_PUBLIC_ORIGIN;
  }
}

/** Build the full backend declaration, including the backend-owned sign-in and
 * sign-out pages Haux may frame. Only `run.start` is handled and coverage is
 * partial; skill capabilities, actions and settings pass through from discovery.
 * The same object is registered and re-published, so userAuth is never dropped
 * on an update. */
export function buildDeclaration(origin: string = configuredPublicOrigin(), tenantId?: string): BackendDeclaration {
  const authQuery = tenantId ? `?hauxTenant=${encodeURIComponent(tenantId)}` : '';
  return {
    displayName: 'stage7',
    agents: AGENTS.map((a) => ({
      id: a.id,
      name: a.name,
      purpose: a.purpose,
      commands: a.commands,
      ...(a.inputSchema ? { inputSchema: a.inputSchema } : {}),
      ...(a.tools ? { tools: a.tools } : {}),
      ...(a.capabilities ? { capabilities: a.capabilities.map((capability) => declaredCapability(capability, tenantId, a.id)) } : {}),
      ...(a.actions ? { actions: a.actions } : {}),
      ...(a.settingsSchema !== undefined ? { settingsSchema: a.settingsSchema } : {}),
      secretFields: [],
      reports: [],
    })),
    connectionCommands: ['run.start'],
    coverage: 'partial',
    userAuth: {
      loginUrl: `${origin}/login${authQuery}`,
      logoutUrl: `${origin}/logout${authQuery}`,
    },
  };
}

/** The published declaration (see buildDeclaration for the origin rule). */
export const DECLARATION: BackendDeclaration = buildDeclaration();

/** Publish the full BackendDeclaration to Haux over the connection key. Returns
 * the upstream status so callers can decide whether a refusal is fatal (an
 * explicit update) or best-effort (registration/boot). Network failures are
 * swallowed and reported as status 0. */
export async function publishHauxDeclaration(
  origin: string,
  connectionId: string,
  hookSecret: string,
  declaration: BackendDeclaration,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const url = `${origin}/v1/connections/${encodeURIComponent(connectionId)}/declaration`;
  try {
    const response = await postToHaux(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hookSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(declaration),
    });
    let payload: Record<string, unknown> = {};
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    return { status: response.status, payload };
  } catch (err) {
    logger.warn(
      { connectionId, err: err instanceof Error ? err.message : String(err) },
      'Could not publish the stage7 declaration to Haux',
    );
    return { status: 0, payload: {} };
  }
}
