import type { SideEffectClass, MCPTrustTier, PermissionRequest, CredentialRequirement } from '../../types/mcp-discovery';

/**
 * Plain-language description of a side-effect class for the permission prompt
 * (§4.1 "What it can do").
 */
export function sideEffectClassLabel(cls: SideEffectClass): string {
  switch (cls) {
    case 'read_only':
      return 'Read-only: it reads data and returns results without changing anything.';
    case 'writes_data':
      return 'Writes data: it creates or updates records in a system.';
    case 'external_action':
      return 'External action: it sends or dispatches something to an external system.';
  }
}

/**
 * Plain-language description of where the tool runs (§4.1 "The tool").
 */
export function whereItRunsLabel(transport: 'remote' | 'local'): string {
  return transport === 'remote'
    ? 'Hosted remotely; stage7 calls it over the network.'
    : 'Run locally by stage7 in a sandbox with restricted filesystem access and an egress allowlist.';
}

/**
 * Trust tier label for the prompt (§4.1 "Trust tier").
 */
export function trustTierLabel(tier: MCPTrustTier): string {
  switch (tier) {
    case 'curated':
      return 'Curated — first-party or organization-vetted.';
    case 'vetted_third_party':
      return 'Vetted third party — a known publisher that passed vetting checks.';
    case 'unvetted':
      return 'Unvetted — not automatically offered.';
  }
}

/**
 * Plain-language credential disclosure for the prompt (§4.1 "Credentials or cost").
 */
export function credentialsLabel(credentials: { needed: boolean; source?: string; keys: string[] }): string {
  if (!credentials.needed) return 'No credentials or subscription required.';
  const keys = credentials.keys.length > 0 ? credentials.keys.join(', ') : 'credential(s)';
  return `Needs credentials: ${keys}. These are held in the Stage7 Secrets Service and released to the call only for its duration; they are never placed in prompts, logs, or tool arguments visible to the model.${credentials.source ? ` Source: ${credentials.source}.` : ''}`;
}

/**
 * Render the human-readable permission prompt text from a request (§4.1).
 * This is the control that carries the most weight; it is written by stage7.
 */
export function renderPermissionPrompt(request: PermissionRequest): string {
  const { candidate } = request;
  const lines: string[] = [];
  lines.push(`Stage7 Tool Permission Request`);
  lines.push(`==============================`);
  lines.push(``);
  lines.push(`Capability needed: ${request.neededCapability}`);
  if (request.triggeringTask) lines.push(`Triggering task: ${request.triggeringTask}`);
  lines.push(``);
  lines.push(`Tool: ${candidate.name}`);
  lines.push(`Publisher / operator: ${candidate.publisher ?? 'MCP library publisher (claim)'}`);
  lines.push(`Where it runs: ${whereItRunsLabel(candidate.transport)}`);
  lines.push(`Trust tier: ${trustTierLabel(candidate.tier)}`);
  lines.push(``);
  lines.push(`What it can do: ${sideEffectClassLabel(request.sideEffectClass)}`);
  lines.push(``);
  lines.push(`What data it will receive: ${request.dataClasses.length > 0 ? request.dataClasses.join(', ') : 'no task-specific data'}`);
  lines.push(``);
  lines.push(`Credentials or cost: ${credentialsLabel(request.credentials)}`);
  lines.push(``);
  lines.push(`Publisher's claim (unverified tool text, not the stage7 explanation): "${candidate.description}"`);
  lines.push(``);
  lines.push(`Scope options:`);
  for (const scope of request.availableScopes) {
    const marker = scope === request.defaultScope ? ' (default)' : '';
    lines.push(`  - ${scope}${marker}`);
  }
  lines.push(``);
  lines.push(`Granting this tool means the agent may use it. It does not waive separate`);
  lines.push(`approval for high-impact actions, which still go through the action gate.`);
  lines.push(``);
  lines.push(`Request expires: ${request.expiresAt?.toISOString() ?? 'never'}`);
  return lines.join('\n');
}
