import type { Tool } from '../../types';
import type { NamedCredentialSource } from '../CredentialProvider';
import type { SandboxRuntimeOptions } from '../../executors/CodeExecutor';

/** Runs another tool by id/name on behalf of a running skill (`__execute_tool`) or an event trigger. */
export type NestedExecutor = (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * Per-run values the sandbox needs beyond input/config/credentials (§4, §5, §8.5).
 * A code tool is the only consumer; native and MCP tools run in-process and read
 * the same values from their own arguments.
 */
export type RuntimeExecutionContext = SandboxRuntimeOptions;

export interface DispatchCredentials {
  resolved: Record<string, string | undefined>;
  sources: NamedCredentialSource[];
}

export interface DispatchOptions {
  tool: Tool;
  input: Record<string, unknown>;
  credentials: DispatchCredentials;
  runtime?: RuntimeExecutionContext;
}
