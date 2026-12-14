import { Tool } from '../types';
import logger from '../utils/logger';
import { httpRequest, llmCallTimeoutMs } from '@stage7/shared';
import { ErrorHandler } from '../utils/ErrorHandler';
import type { CodeExecutorCredentials } from '../executors/CodeExecutor';
import { DockerLocalDriver } from '../runners/DockerLocalDriver';
import type { SandboxExecutionDriver } from '../runners/SandboxExecutionDriver';
import { NamedCredentialSource } from '../services/CredentialProvider';
import { ReasoningExecutor } from '../executors/ReasoningExecutor';
import { PluginGenerator } from '../services/PluginGenerator';
import { ToolDiscovery } from '../services/ToolDiscovery';
import { MCPClient, MCPHTTPClient } from '../services/MCPClient';
import { validateAgainstOutputSchema, parseToolOutputJson } from '../utils/schemaValidator';
import { extractJsonObject } from '../adk/resilience';
import { assertPublicUrl } from '../utils/assertPublicUrl';
import { recordRunTrace } from './RunTrace';
import { schemaRecord, type ToolConfigResolver } from './ToolConfig';
import { hydrationForRun } from '../adk/hydration';
import type { EventOrigin, StoreWrite } from '../adk/events';
import type { SandboxRuntimeOptions } from '../executors/CodeExecutor';
import { createNativeExecutor, isResolvableExecutorKey, resolveNativeBinding, type NativeExecutor } from './ExecutorBindings';

/**
 * Per-run values the sandbox needs beyond input/config/credentials (§4, §5, §8.5).
 * A code tool is the only consumer; native and MCP tools run in-process and read
 * the same values from their own arguments.
 */
export type RuntimeExecutionContext = SandboxRuntimeOptions;

const BRAIN_URL = process.env.BRAIN_URL || 'http://brain:3100';
const HEALING_SYSTEM_PROMPT = `You are a senior engineer debugging a failed code execution. Given the error message, source code, and input that caused the failure, provide a corrected version of the code. Output ONLY a single JSON object with this exact shape: { "sourceCode": "corrected code string", "explanation": "brief explanation of the fix" }`;
const MAX_HEALING_ATTEMPTS = 2;

function generatedToolUsesProcessEnvironment(language: unknown, sourceCode: string): boolean {
  return language === 'javascript'
    ? /\bprocess\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])/.test(sourceCode)
    : /\bos\s*\.\s*(?:environ\b|getenv\s*\()|\bgetenv\s*\(|\bfrom\s+os\s+import\s+[^;\n]*\b(?:environ|getenv)\b/.test(sourceCode);
}

function toolFailureMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const parsed = typeof value === 'string' ? parseToolOutputJson(value) : value;
  const payload = schemaRecord(parsed);
  if (!payload) return undefined;
  // An explicit `error` string indicates failure unless the payload also
  // declares `success: false` — in that case the tool is reporting a nested
  // callee's failure, not its own (the code process itself exited 0).
  if (typeof payload.error === 'string' && payload.error.trim() && payload.success !== false) {
    return payload.error.trim();
  }
  if (payload.isError === true || payload.status === 'failed') {
    return 'Tool returned an explicit failure result';
  }
  // Don't recurse when top-level already has explicit success/failure
  if ('success' in payload || 'isError' in payload || 'status' in payload) return undefined;
  for (const key of ['output', 'data', 'result']) {
    const message = toolFailureMessage(payload[key], depth + 1);
    if (message) return message;
  }
  return undefined;
}

/** Runs another tool by id/name on behalf of a running skill (`__execute_tool`) or an event trigger. */
export type NestedExecutor = (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * Recover the provider's HTTP status from a plugin's failure text (e.g.
 * `HTTP 401: Invalid Username`). Plugins report the status they saw, but as
 * prose; extracting it lets the classifier distinguish a credential rejection
 * (401) from a malformed request (4xx/404) from a documented rule (422)
 * instead of guessing from words alone.
 */
function providerStatusFromMessage(message: string): number | undefined {
  const match = /\b(?:HTTP\s*)?([45]\d{2})\b/.exec(message);
  if (!match) return undefined;
  const status = Number(match[1]);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined;
}

/**
 * The `{ success, error, durationMs, ...data }` envelope every native executor
 * result follows. A result without a `success` flag is a dispatch failure, not
 * a silent pass-through.
 */
function normalizeNativeResult(
  result: unknown,
): { success: boolean; error?: string; durationMs?: number; data: Record<string, unknown> } {
  if (!result || typeof result !== 'object' || !('success' in result)) {
    return { success: false, data: {}, error: 'Native executor returned no success flag' };
  }
  const { success, error, durationMs, ...data } = result as Record<string, unknown>;
  if (success !== true) {
    return { success: false, data: {}, error: typeof error === 'string' ? error : 'Native executor failed' };
  }
  return {
    success: true,
    ...(durationMs !== undefined ? { durationMs: durationMs as number } : {}),
    data,
  };
}

/**
 * Turns a (tool, input, resolved credentials) triple into an actual execution:
 * native executor binding, sandboxed code (with LLM self-healing), OpenAPI / MCP /
 * reasoning tools, manifest-keyed native bindings, discovery, and plugin auto-generation.
 *
 * Holds no per-execution state. The registry and MCP client map are the executor's
 * own, shared by reference.
 */
export class ToolDispatcher {
  private reasoningExecutor = new ReasoningExecutor();
  private sandboxDriver: SandboxExecutionDriver = new DockerLocalDriver();
  private pluginGenerator = new PluginGenerator();
  private toolDiscovery = new ToolDiscovery();

  constructor(
    private readonly toolRegistry: Map<string, Tool> | null,
    private readonly mcpClients: Map<string, MCPClient | MCPHTTPClient>,
    private readonly config: ToolConfigResolver,
    private readonly nestedExecutor: NestedExecutor,
  ) {}

  async generatePlugin(request: {
    description: string;
    requirements?: string[];
    context?: Record<string, unknown>;
  }): Promise<{ success: boolean; tool?: Tool; error?: string }> {
    return this.pluginGenerator.generate(request);
  }

  async healCodeTool(
    tool: Tool,
    input: Record<string, unknown>,
    errorMessage: string,
  ): Promise<{ success: boolean; fixedSourceCode?: string; error?: string }> {
    const manifest = tool.manifest as Record<string, unknown> | undefined;
    const sourceCode = (manifest?.sourceCode as string) || '';
    if (!sourceCode) {
      return { success: false, error: 'No sourceCode to heal' };
    }

    const userPrompt = `ERROR: ${errorMessage}\n\nINPUT: ${JSON.stringify(input, null, 2)}\n\nCODE:\n${sourceCode}\n\nProvide the corrected code.`;

    try {
      const response = await httpRequest(`${BRAIN_URL}/api/brain/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: userPrompt,
          systemPrompt: HEALING_SYSTEM_PROMPT,
          options: { temperature: 0.2, maxTokens: 4096 },
        }),
        // Code healing is an LLM completion; it needs the long ceiling.
        timeoutMs: llmCallTimeoutMs(),
      });

      if (!response.ok) {
        const text = await response.text();
        return { success: false, error: `Brain returned ${response.status}: ${text.slice(0, 200)}` };
      }

      const data = (await response.json()) as { content: string };
      const parsed = extractJsonObject(data.content);
      if (!parsed) {
        return { success: false, error: 'LLM response did not contain valid JSON' };
      }

      const fixedSourceCode = parsed.sourceCode as string;
      if (!fixedSourceCode || typeof fixedSourceCode !== 'string') {
        return { success: false, error: 'LLM response missing sourceCode' };
      }

      logger.info({ toolId: tool.id, healing: true }, 'Code tool healed by Brain');
      return { success: true, fixedSourceCode };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      logger.error({ toolId: tool.id, error: errorMessage }, 'Code healing failed');
      return { success: false, error: errorMessage };
    }
  }

  /**
   * Native tools bind in-process: the manifest's `executor` key names an
   * executor class in ExecutorBindings, instantiated here. No code file is
   * loaded — a folder-hosted code tool travels the sandbox path instead.
   */
  private bindNativeExecutor(executorKey: string): NativeExecutor | undefined {
    return isResolvableExecutorKey(executorKey) ? createNativeExecutor(executorKey) : undefined;
  }

  /**
   * MCP Tool Discovery hook (§3). When a tool is not registered, ask the MCP
   * Tool Executive to search approved MCP library sources. If a candidate
   * needs user permission, throw MCPToolDiscoveryRequiredError so the caller
   * can present the permission request. If pre-approved or already granted,
   * integrate and retry with the new tool. Otherwise fall through so the
   * existing dispatch fallback (plugin generation, discovery) still applies.
   */
  async dispatch(
    tool: Tool,
    input: Record<string, unknown>,
    credentials: { resolved: Record<string, string | undefined>; sources: NamedCredentialSource[] },
    runtime?: RuntimeExecutionContext,
  ): Promise<Record<string, unknown>> {
    const { resolved, sources } = credentials;
    const manifest = tool.manifest as Record<string, unknown> | undefined;
    const capabilities = Array.isArray(manifest?.capabilities) ? (manifest.capabilities as string[]) : [];

    // === Explicit native executor binding (checked first) ===
    const executorKey = manifest?.executor as string | undefined;
    if (executorKey) {
      // Input normalization: shallow-copy input and add camelCase aliases for snake_case keys
      const normalizedInput: Record<string, unknown> = { ...input };
      for (const key of Object.keys(input)) {
        if (key.includes('_')) {
          const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
          if (camelKey !== key) {
            normalizedInput[camelKey] = input[key];
          }
        }
      }

      // Vendor identity is manifest data (the schema requires `vendor` for
      // executor: 'vendor'); no name inference.
      if (executorKey === 'vendor' && normalizedInput.vendor === undefined && typeof manifest?.vendor === 'string') {
        normalizedInput.vendor = manifest.vendor;
      }

      try {
        const executor = this.bindNativeExecutor(executorKey);
        if (!executor) {
          return { output: { error: `Native tool '${tool.name}' declares executor '${executorKey}', which is not a resolvable native executor` } };
        }

        const result = await executor.execute(normalizedInput, resolved);
        const normalized = normalizeNativeResult(result);
        if (!normalized.success) {
          return { output: { error: normalized.error } };
        }
        // Return success result with data fields and durationMs where available
        return {
          ...normalized.data,
          ...(normalized.durationMs !== undefined ? { durationMs: normalized.durationMs } : {}),
        };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        logger.error({ toolId: tool.id, executorKey, error }, 'Native executor failed');
        return { output: { error } };
      }
    }
    // If no executorKey, fall through to code / MCP / manifest-keyed dispatch below
    if (tool.type === 'code' || manifest?.language) {
      const language = (manifest?.language as string) || 'javascript';
      const sourceCode = (manifest?.sourceCode as string) || '';
      const validation = manifest?.validation as Record<string, unknown> | undefined;
      if (validation?.method === 'isolated-contract-tests' && generatedToolUsesProcessEnvironment(language, sourceCode)) {
        return {
          error:
            'Generated tool depends on process environment variables, which cannot be configured at runtime. Recreate it using declared runtime configuration instead.',
        };
      }
      //const entrypoint = (manifest?.entrypoint as string) || 'index.js';

      if (!sourceCode) {
        return { output: { error: 'Code tool is missing sourceCode in manifest' } };
      }

      let codeToRun = sourceCode;
      let healingAttempts = 0;
      let lastError: string | undefined;
      // The last attempt's write log, hoisted out of the healing loop so the
      // failure returns below can attach it (OD-25 D4): a run that wrote real
      // data and then failed keeps that evidence in its execution record.
      let lastStoreWrites: StoreWrite[] | undefined;

      while (healingAttempts <= MAX_HEALING_ATTEMPTS) {
        const result = await this.sandboxDriver.execute(
          {
            language: language as 'javascript' | 'typescript' | 'python',
            code: codeToRun,
            input,
            config: this.config.resolveSkillConfig(tool, input),
            credentials: credentials.resolved,
            executorCallback: this.nestedExecutor,
            timeoutMs: (manifest && typeof manifest === 'object' && (manifest as Record<string, unknown>).timeoutMs) as number | undefined,
            persistenceEnvVar: (manifest && typeof manifest === 'object'
              ? (manifest as Record<string, unknown>).persistenceEnvVar
              : undefined) as string | undefined,
            runtime: {
              ...(runtime ?? {}),
              // Only the chains this Skill can touch. The adapters are serialized
              // into the sandbox process, so shipping another domain's code there
              // would be both wasteful and a stranger boundary than necessary.
              hydration: hydrationForRun((manifest as Record<string, unknown> | undefined)?.collections).adapters as unknown as Record<
                string,
                Array<{ toVersion: number; upgrade: (...args: unknown[]) => unknown }>
              >,
            },
          },
          { resolved, sources } as CodeExecutorCredentials,
        );

            // The dispatch chain the run executed in (§8.5), read back from the
            // sandbox so it can be attached to the events this run announces.
            // The last attempt's write log, kept for the failure returns below
            // (OD-25 D4): a run that crashed after writing still hands its log —
            // with each entry's ok/error outcome — to the caller.
            lastStoreWrites = result.storeWrites;
            const loop: EventOrigin | undefined = result.loop
              ? { origin: result.loop.origin, depth: result.loop.depth }
              : runtime?.loop?.origin
                ? { origin: runtime.loop.origin, depth: runtime.loop.depth ?? 0 }
                : undefined;

        if (result.success) {
          if (healingAttempts > 0 && manifest && typeof manifest === 'object') {
            (manifest as Record<string, unknown>).sourceCode = codeToRun;
            logger.info({ toolId: tool.id, healingAttempts }, 'Healed code persisted to tool manifest');
          }
          // Hold code tools to their declared outputSchema. A skill that promises a contract and emits
          // something else was previously indistinguishable from one that kept it.
          const schemaIssues = validateAgainstOutputSchema(parseToolOutputJson(result.output), tool.outputSchema);
          if (schemaIssues.length > 0) {
            logger.error({ toolId: tool.id, issues: schemaIssues }, 'Tool result does not match its declared outputSchema');
          }
          const failureMessage = toolFailureMessage(result.output);
          if (failureMessage) {
            // The process exited cleanly but the plugin reports a failure payload
            // (`{"error": ...}`). That is a real failure, and the executor is the
            // plugin's client: classify it before returning so the agent learns
            // WHAT to do, not just a raw provider string. A provider-shaped
            // defect (wrong method/path/parameter, encoding) is healable here —
            // the code is data — so it takes the same healing path as a crash
            // instead of being handed on as an unfixable error.
            const classified = ErrorHandler.classify(failureMessage, tool.id, {
              statusCode: providerStatusFromMessage(failureMessage),
              providerMessage: failureMessage,
            });
            if (ErrorHandler.isCodeExecutionError(classified) && healingAttempts < MAX_HEALING_ATTEMPTS) {
              lastError = failureMessage;
              const healing = await this.healCodeTool(tool, input, failureMessage);
              if (healing.success && healing.fixedSourceCode) {
                codeToRun = healing.fixedSourceCode;
                healingAttempts++;
                logger.info(
                  { toolId: tool.id, attempt: healingAttempts, category: classified.category },
                  'Healing plugin after provider rejected the request shape',
                );
                continue;
              }
              logger.warn(
                { toolId: tool.id, healingError: healing.error, category: classified.category },
                'Plugin-defect healing did not produce a fix; returning the classified failure',
              );
            }
            return {
              ...ErrorHandler.formatResult(classified),
              output: result.output,
              // A failed run's write log travels with the failure (OD-25 D4):
              // the entries carry ok/error, so the execution record keeps the
              // evidence of what the run did and did not manage to store.
              ...(result.storeWrites ? { storeWrites: result.storeWrites } : {}),
            };
          }
          return {
            output: result.output,
            exitCode: result.exitCode ?? 0,
            durationMs: result.durationMs,
            ...(result.storeWrites ? { storeWrites: result.storeWrites } : {}),
            ...(loop ? { loop } : {}),
            ...(schemaIssues.length > 0 ? { outputSchemaIssues: schemaIssues } : {}),
          };
        }

        lastError = result.error;
        if (healingAttempts >= MAX_HEALING_ATTEMPTS) break;

        // Classify the error — if it's a code execution error, try healing.
        // If it's a timeout or transient error, also try healing.
        const classified = ErrorHandler.classify(lastError || 'Tool execution failed without a recorded error message.', tool.id);

        if (ErrorHandler.isCodeExecutionError(classified)) {
          const healing = await this.healCodeTool(tool, input, lastError || 'Unknown execution error');
          if (!healing.success || !healing.fixedSourceCode) {
            logger.warn(
              { toolId: tool.id, healingError: healing.error, classified: classified.category },
              'Healing failed, aborting retries',
            );
            break;
          }

          codeToRun = healing.fixedSourceCode;
          healingAttempts++;
          logger.info({ toolId: tool.id, attempt: healingAttempts, category: classified.category }, 'Retrying with healed code');
          recordRunTrace({
            executionId: runtime?.executionId ?? '',
            phase: 'execute',
            event: 'dispatch.retry',
            reason: 'healed-code',
            detail: { toolId: tool.id, attempt: healingAttempts, category: classified.category },
          });
          continue;
        }

        // Non-code-execution error — don't heal, return classified error
        logger.warn(
          { toolId: tool.id, classified: classified.category, severity: classified.severity },
          'Non-healable error, returning classified result',
        );
        // A partial run's write log travels with the failure (OD-25 D4).
        return {
          ...ErrorHandler.formatResult(classified),
          ...(lastStoreWrites ? { storeWrites: lastStoreWrites } : {}),
        };
      }

      // All healing attempts exhausted — return classified error
      const finalClassified = ErrorHandler.classify(lastError || 'Tool execution failed after exhausting healing attempts.', tool.id);
      logger.warn(
        { toolId: tool.id, attempts: healingAttempts, classified: finalClassified.category },
        'Healing exhausted, returning classified error',
      );
      return {
        ...ErrorHandler.formatResult(finalClassified),
        ...(lastStoreWrites ? { storeWrites: lastStoreWrites } : {}),
      };
    }

    switch (tool.type) {
      case 'openapi': {
        if (!manifest?.urlTemplate) break;
        const urlTemplate = manifest.urlTemplate as string;
        const method = ((manifest?.method as string) || 'GET').toUpperCase();
        const url = urlTemplate.replace(/\{(\w+)\}/g, (_, key) => encodeURIComponent((input[key] as string) || key));

        // SSRF guard: validate the resolved URL (lexical checks only; DNS
        // resolution is out of scope — see assertPublicUrl).
        let targetUrl: URL;
        try {
          targetUrl = new URL(url);
        } catch {
          return { error: `Invalid URL template: ${urlTemplate}` };
        }
        try {
          assertPublicUrl(targetUrl);
        } catch (err) {
          return { error: err instanceof Error ? err.message : 'URL failed the SSRF safety check' };
        }

        const fetchOptions: RequestInit = {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(resolved.Authorization ? { Authorization: resolved.Authorization } : {}),
            ...(resolved['api-key'] ? { 'api-key': resolved['api-key'] } : {}),
            ...((manifest.headers as Record<string, string>) || {}),
          },
        };

        if (method !== 'GET' && method !== 'HEAD' && input.body !== undefined) {
          fetchOptions.body = JSON.stringify(input.body);
        }

        let response: Response | null = null;
        let data: any;
        try {
          // Manual redirect handling to prevent SSRF via redirect
          let currentUrl = url;
          const maxRedirects = 5;
          for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
            response = await fetch(currentUrl, {
              ...fetchOptions,
              redirect: 'manual',
            });

            if (response.status >= 300 && response.status < 400) {
              const location = response.headers.get('location');
              if (!location || redirectCount >= maxRedirects) {
                break;
              }
              let nextUrl: URL;
              try {
                nextUrl = new URL(location, currentUrl);
              } catch {
                break;
              }
              try {
                assertPublicUrl(nextUrl);
              } catch (err) {
                const reason = err instanceof Error ? err.message : 'unsafe redirect target';
                logger.warn({ from: currentUrl, to: nextUrl.toString() }, 'OpenAPI redirect rejected by SSRF guard');
                return { error: `Redirect not allowed: ${reason}` };
              }
              currentUrl = nextUrl.toString();
              continue;
            }
            break;
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          logger.error({ url, err: errMsg }, 'OpenAPI fetch failed');
          return { error: `Request failed: ${errMsg}` };
        }

        try {
          if (!response) {
            data = { text: '' };
          } else if ((response as any).bodyUsed) {
            try {
              const txt = await (response as any).text();
              try {
                data = JSON.parse(txt);
              } catch {
                data = { text: txt };
              }
            } catch {
              data = { text: '' };
            }
          } else {
            try {
              data = await response.json();
            } catch (jsonErr) {
              try {
                const txt = await response.text();
                try {
                  data = JSON.parse(txt);
                } catch {
                  data = { text: txt };
                }
              } catch {
                data = { text: '' };
              }
            }
          }
          return { status: response ? response.status : 0, data };
        } catch {
          data = { text: await (response ? response.text() : Promise.resolve('')) };
          return { status: response ? response.status : 0, data };
        }
      }

      case 'mcp': {
        // The Executive pipeline (ToolIntegrator) registers integrated MCP
        // tools with the server id in `manifest.mcpSourceId` /
        // `externalConfig.mcpServerId`; the legacy registerMCPServer() shape
        // keeps it in `manifest.server`. One execution path for both.
        const externalConfig = tool.externalConfig as
          | { mcpServerId?: string; mcpToolName?: string }
          | undefined;
        const serverId = (manifest?.server as string | undefined)
          ?? (manifest?.mcpSourceId as string | undefined)
          ?? externalConfig?.mcpServerId;
        if (!serverId) break;
        // Facade tools: one stage7 tool fronts several MCP tools on the same
        // server, selected by an input field (`mcpToolNameField`). The manifest
        // allowlist (`mcpTools`) is the read-only/write boundary — an operation
        // outside it never reaches the server. Executive-integrated tools keep
        // the externalConfig name; the field selector only applies when the
        // manifest declares it.
        const allowedTools = Array.isArray(manifest?.mcpTools)
          ? (manifest?.mcpTools as unknown[]).filter((t): t is string => typeof t === 'string')
          : undefined;
        const nameField = typeof manifest?.mcpToolNameField === 'string' ? manifest.mcpToolNameField : undefined;
        let mcpToolName = externalConfig?.mcpToolName ?? tool.name;
        let callArgs = input;
        if (nameField) {
          const selected = input[nameField];
          if (typeof selected !== 'string' || selected.length === 0) {
            return { output: { error: `MCP tool '${tool.name}' requires '${nameField}' to name the operation (${allowedTools ? allowedTools.join(', ') : 'see manifest'})` } };
          }
          if (allowedTools && !allowedTools.includes(selected)) {
            return { output: { error: `Operation '${selected}' is not allowed for MCP tool '${tool.name}'. Allowed: ${allowedTools.join(', ')}` } };
          }
          mcpToolName = selected;
          // The selector names the MCP tool; the server would reject it as an
          // unknown argument, so it is stripped from the call.
          const { [nameField]: _selector, ...rest } = input;
          callArgs = rest;
        } else if (allowedTools && !allowedTools.includes(mcpToolName)) {
          return { output: { error: `MCP tool '${mcpToolName}' is not allowed for tool '${tool.name}'. Allowed: ${allowedTools.join(', ')}` } };
        }
        const client = this.mcpClients.get(serverId);
        if (!client) {
          return { output: { error: `MCP server '${serverId}' not configured. Register it via registerMCPServer().` } };
        }

        try {
          const result = await client.callTool(mcpToolName, callArgs);
          return {
            content: result.content,
            isError: result.isError,
          };
        } catch (err) {
          return { error: `MCP tool execution failed: ${(err as Error).message}` };
        }
      }
      case 'reasoning': {
        const result = await this.reasoningExecutor.execute(tool, input);
        return result;
      }
      default:
        break;
    }

    if (tool.type === 'mcp' && !manifest?.server && manifest?.configSchema) {
      return { output: { error: `MCP tool '${tool.name}' is missing MCP server configuration.` } };
    }

    // === Manifest-keyed native dispatch ===
    // The binding (payload shape and result mapping) is read from the tool's
    // manifest data — `executor` first, then declared capabilities — never
    // from tool-name substrings.
    const resolvedBinding = resolveNativeBinding(manifest, capabilities);
    if (resolvedBinding) {
      const { key, binding } = resolvedBinding;
      const executor = this.bindNativeExecutor(key);
      if (!executor) {
        return { output: { error: `No executor bound for ${binding.label} tool '${tool.name}'` } };
      }
      const exec = normalizeNativeResult(
        await executor.execute(binding.buildInput(input, manifest), resolved),
      );
      if (!exec.success) {
        return { output: { error: exec.error } };
      }
      return binding.mapOutput(exec.data);
    }


    const discovered = await this.toolDiscovery.discoverAndRegister(tool.name + ' ' + tool.description, {
      register: (t: Tool) => {
        if (this.toolRegistry) {
          this.toolRegistry.set(t.id, t);
        }
      },
    });

    if (discovered) {
      logger.info({ toolId: discovered.id, source: (discovered.manifest as Record<string, unknown>)?.source }, 'External tool discovered');
      return {
        status: 'discovered',
        toolId: discovered.id,
        source: (discovered.manifest as Record<string, unknown>)?.source as string,
        packageName: (discovered.manifest as Record<string, unknown>)?.packageName as string,
        installCommand: (discovered.manifest as Record<string, unknown>)?.installCommand as string,
        message: `Discovered external tool: ${discovered.name}. Install it to use this capability.`,
        requiresInstallation: true,
      };
    }

    // Plugin generation happens only on explicit request (generatePlugin —
    // routes/tools.ts); the dispatch path no longer silently asks the LLM to
    // invent a plugin for unmatched tools.

    const message = `Unsupported tool type: ${tool.type}. Register a real executor or MCP server for this tool.`;
    // Top-level `error` marks the execution failed for ToolExecutor.execute;
    // `output.error` keeps the dispatch-level failure shape callers read.
    return {
      error: message,
      output: { error: message },
      toolName: tool.name,
    };
  }
  setToolRegistry(registry: Map<string, Tool> | null): void {
    (this as any).toolRegistry = registry;
  }
}