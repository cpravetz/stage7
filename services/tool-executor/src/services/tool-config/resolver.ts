import { Tool, ToolExecution } from '../../types';
import type { NamedCredentialSource } from '../CredentialProvider';
import { validateConfigSchema } from './validation';
import { resolveCredentials } from './credentials';
import { hydrateSecretInputs, storeSecretOutputs } from './secrets';
import { resolveSkillConfig } from './config';

/**
 * Resolves everything a tool needs before it can run: required-config validation,
 * credential lookup (vault / env / config), secret-input hydration, secret-output
 * storage, and the merged Skill config handed to code tools.
 *
 * `pendingCredentialOverrides` is shared by reference with the executor, which owns
 * the lifecycle of those entries (set on submit, cleared after a run).
 */
export class ToolConfigResolver {
  constructor(private readonly pendingCredentialOverrides: Map<string, Record<string, string>>) {}

  async validateConfigSchema(tool: Tool, input: Record<string, unknown>, executionId: string): Promise<ToolExecution | null> {
    return validateConfigSchema(tool, input, executionId);
  }

  async resolveCredentials(
    tool: Tool,
    _input: Record<string, unknown>,
    executionId?: string,
  ): Promise<{ resolved: Record<string, string | undefined>; sources: NamedCredentialSource[] }> {
    return resolveCredentials(tool, _input, executionId, this.pendingCredentialOverrides);
  }

  async hydrateSecretInputs(tool: Tool, input: Record<string, unknown>, resolvedValues: string[]): Promise<Record<string, unknown>> {
    return hydrateSecretInputs(tool, input, resolvedValues);
  }

  async storeSecretOutputs(tool: Tool, output: unknown, tenantId: unknown, resolvedValues: string[]): Promise<unknown> {
    return storeSecretOutputs(tool, output, tenantId, resolvedValues);
  }

  resolveSkillConfig(tool: Tool, input: Record<string, unknown>): Record<string, unknown> {
    return resolveSkillConfig(tool, input);
  }
}
