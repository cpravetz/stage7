import logger from '../../utils/logger';
import { recordRunTrace } from '../RunTrace';
import { validateAgainstOutputSchema, parseToolOutputJson } from '../../utils/schemaValidator';
import { ErrorHandler } from '../../utils/ErrorHandler';
import { hydrationForRun } from '../../adk/hydration';
import type { Tool } from '../../types';
import type { SandboxExecutionDriver } from '../../runners/SandboxExecutionDriver';
import type { CodeExecutorCredentials } from '../../executors/CodeExecutor';
import type { EventOrigin, StoreWrite } from '../../adk/events';
import type { RuntimeExecutionContext, NestedExecutor, DispatchCredentials } from './types';
import {
  MAX_HEALING_ATTEMPTS,
  generatedToolUsesProcessEnvironment,
  toolFailureMessage,
  providerStatusFromMessage,
  healCodeToolViaBrain,
} from './helpers';

/**
 * Sandboxed code-tool execution with LLM self-healing. Returns the exact
 * dispatch result record the original inline code case built (no envelope).
 */
export async function executeCodeTool(
  tool: Tool,
  input: Record<string, unknown>,
  credentials: DispatchCredentials,
  runtime: RuntimeExecutionContext | undefined,
  nestedExecutor: NestedExecutor,
  sandboxDriver: SandboxExecutionDriver,
  configResolver: (tool: Tool, input: Record<string, unknown>) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { resolved, sources } = credentials;
  const manifest = tool.manifest as Record<string, unknown> | undefined;
  const language = (manifest?.language as string) || 'javascript';
  const sourceCode = (manifest?.sourceCode as string) || '';
  const validation = manifest?.validation as Record<string, unknown> | undefined;
  if (validation?.method === 'isolated-contract-tests' && generatedToolUsesProcessEnvironment(language, sourceCode)) {
    return {
      error:
        'Generated tool depends on process environment variables, which cannot be configured at runtime. Recreate it using declared runtime configuration instead.',
    };
  }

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
    const result = await sandboxDriver.execute(
      {
        language: language as 'javascript' | 'typescript' | 'python',
        code: codeToRun,
        input,
        config: configResolver(tool, input),
        credentials: credentials.resolved,
        executorCallback: nestedExecutor,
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
          const healing = await healCodeToolViaBrain(tool, input, failureMessage);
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
      const healing = await healCodeToolViaBrain(tool, input, lastError || 'Unknown execution error');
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
