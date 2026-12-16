import logger from '../utils/logger';
import { credentialProvider } from '../services/CredentialProvider';
import { MCPClient, MCPHTTPClient, MCPServerConfig, substituteMcpCredentials } from '../services/MCPClient';
import type { ToolExecutorConfig } from './tool-executor-config';

export function registerMCPServer(executorConfig: ToolExecutorConfig, config: MCPServerConfig): void {
  executorConfig.mcpServerConfigs.set(config.id, config);
  if (config.url) {
    executorConfig.mcpClients.set(config.id, new MCPHTTPClient(config));
  } else {
    executorConfig.mcpClients.set(config.id, new MCPClient(config));
  }
  logger.info({ serverId: config.id, name: config.name }, 'MCP server registered');
}

/**
 * Register an MCP server whose env/header values may reference vault-backed
 * credentials: declare `credentials` sources and use `${credentials.<key>}`
 * placeholders in `env`/`headers`. Sources resolve through CredentialProvider
 * (vault first, then env) at registration; an unresolved placeholder fails
 * registration loudly instead of starting a server that cannot authenticate.
 */
export async function registerMCPServerWithCredentials(executorConfig: ToolExecutorConfig, config: MCPServerConfig): Promise<void> {
  const declarations = config.credentials || [];
  const resolved: Record<string, string | undefined> = {};
  for (const declaration of declarations) {
    resolved[declaration.key] = await credentialProvider.resolve({
      vaultSecretId: declaration.vaultSecretId,
      envVar: declaration.envVar,
    });
  }
  const { env, headers, missing } = substituteMcpCredentials(config, resolved);
  if (missing) {
    throw new Error(
      `MCP server '${config.id}' declares credentials ${declarations.map((d) => d.key).join(', ') || '(none)'}, ` +
      `but the ${missing.map} placeholder \${credentials.${missing.key}} could not be resolved. ` +
      `Store the credential in the Vault or set its environment variable.`,
    );
  }
  registerMCPServer(executorConfig, { ...config, env, headers, credentials: declarations });
}

export function unregisterMCPServer(executorConfig: ToolExecutorConfig, id: string): void {
  const client = executorConfig.mcpClients.get(id);
  if (client instanceof MCPClient) {
    client.disconnect().catch(() => {});
  }
  executorConfig.mcpClients.delete(id);
  executorConfig.mcpServerConfigs.delete(id);
}
