import type { NamedCredentialSource } from '../../services/CredentialProvider';
import { createCallbackBridge as createSandboxCallbackBridge } from './callbackBridge';
import { executeJavaScript as runJavaScript } from './javascriptRunner';
import { executePython as runPython } from './pythonRunner';
import type { CodeExecutionOptions, CodeExecutionResult, CodeExecutorCredentials } from './types';

/**
 * Executes JavaScript, TypeScript, or Python code in a child-process sandbox.
 *
 * The implementation is split across the modules in this directory:
 * `types` (options/results), `isolatedCommand` (bubblewrap/prlimit
 * isolation), `httpMocks` and the language preludes (sandbox script
 * construction), `authPrelude` (stage7-auth source + vault token),
 * `callbackBridge` (nested-tool loopback bridge), `sandboxEnv` (persistence
 * and credential env injection), `cleanup` (sidecar reads + sandbox
 * teardown), `processRunner` (spawn/timeout/output/result normalization),
 * and the per-language runners. `../CodeExecutor.ts` re-exports this class
 * and the public types so existing imports are unchanged.
 */
export class CodeExecutor {
  private static readonly MAX_TIMEOUT_MS = 300000; // 5 minutes max
  private static readonly DEFAULT_TIMEOUT_MS = 30000;
  private static readonly MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MB max output

  async execute(options: CodeExecutionOptions, credentials?: CodeExecutorCredentials | Record<string, string | undefined>): Promise<CodeExecutionResult> {
    const startTime = Date.now();
    const timeoutMs = Math.min(
      options.timeoutMs ?? CodeExecutor.DEFAULT_TIMEOUT_MS,
      CodeExecutor.MAX_TIMEOUT_MS
    );

    const resolvedCreds: Record<string, string | undefined> =
      (credentials as CodeExecutorCredentials)?.resolved ??
      (credentials as Record<string, string | undefined>) ??
      {};
    const sourceMappings: NamedCredentialSource[] =
      (credentials as CodeExecutorCredentials)?.sources ?? [];

    const isolatedCredentialsMatch = Object.entries(resolvedCreds).every(
      ([key, value]) => value === options.testCredentials?.[key],
    ) && Object.keys(resolvedCreds).length === Object.keys(options.testCredentials || {}).length;
    if (options.isolated && (
      options.executorCallback
      || options.persistenceEnvVar
      || options.config
      || options.credentials
      || (options.httpMocks && !Array.isArray(options.httpMocks))
      || sourceMappings.length > 0
      || !isolatedCredentialsMatch
    )) {
      return {
        success: false,
        error: 'Isolated plugin tests cannot receive callbacks, persistence, configuration, or credentials.',
        durationMs: Date.now() - startTime,
      };
    }
    if (options.httpMocks?.length && !options.isolated) {
      return {
        success: false,
        error: 'HTTP fixtures are only supported in isolated plugin tests.',
        durationMs: Date.now() - startTime,
      };
    }

    if (options.language === 'javascript' || options.language === 'typescript') {
      return this.executeJavaScript(options, timeoutMs, startTime, resolvedCreds, sourceMappings);
    }

    if (options.language === 'python') {
      return this.executePython(options, timeoutMs, startTime, resolvedCreds, sourceMappings);
    }

    return {
      success: false,
      error: `Unsupported language: ${options.language}. Supported: javascript, typescript, python`,
      durationMs: Date.now() - startTime,
    };
  }

  private createCallbackBridge(
    callback: (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>
  ): Promise<{ url: string; close: () => Promise<void> }> {
    return createSandboxCallbackBridge(callback);
  }

  private async executeJavaScript(
    options: CodeExecutionOptions,
    timeoutMs: number,
    startTime: number,
    resolvedCreds: Record<string, string | undefined>,
    sourceMappings: NamedCredentialSource[],
  ): Promise<CodeExecutionResult> {
    return runJavaScript(options, timeoutMs, startTime, resolvedCreds, sourceMappings);
  }

  private async executePython(
    options: CodeExecutionOptions,
    timeoutMs: number,
    startTime: number,
    resolvedCreds: Record<string, string | undefined>,
    sourceMappings: NamedCredentialSource[],
  ): Promise<CodeExecutionResult> {
    return runPython(options, timeoutMs, startTime, resolvedCreds, sourceMappings);
  }
}
