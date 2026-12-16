import { MissionCredentialRequest } from '../../../../types/workflow';
import type { ParseCredentialResponseFn } from '../helpers/credential-response';
import type { ConfiguredCredentialReferencesFn } from '../helpers/configured-credentials';

export interface CredentialResolutionDeps {
  parseCredentialResponse: ParseCredentialResponseFn;
  configuredCredentialReferences: ConfiguredCredentialReferencesFn;
}

export interface ResolveCredentialsArgs {
  credentialRequest: MissionCredentialRequest;
  interactionResponse?: string;
  continuation: {
    headers?: Record<string, string>;
  };
}

export type ResolveCredentialsFn = (args: ResolveCredentialsArgs) => Promise<Record<string, string>>;

type CredentialContext = {
  toolId: string;
  toolName: string;
  missingCredentials: MissionCredentialRequest['missingCredentials'];
  labelByKey: Map<string, string>;
  headers?: Record<string, string>;
};

async function resolveSuppliedValues(
  deps: CredentialResolutionDeps,
  context: CredentialContext,
  parsedValues: Record<string, string>,
): Promise<{ values: Record<string, string>; unresolved: string[] }> {
  const values: Record<string, string> = {};
  const unresolved: string[] = [];
  for (const { key } of context.missingCredentials) {
    const supplied = parsedValues[key];
    if (supplied === undefined) {
      unresolved.push(key);
      continue;
    }
    if (/^secret:/i.test(supplied)) {
      const secretName = supplied.slice('secret:'.length);
      const resolved = await deps.configuredCredentialReferences(context.toolId, [{ key, label: context.labelByKey.get(key) ?? key }], {
        candidateNames: { [key]: [secretName] },
        tool: { id: context.toolId, name: context.toolName },
        headers: context.headers,
      });
      values[key] = resolved[key];
    } else {
      values[key] = supplied;
    }
  }
  return { values, unresolved };
}

async function resolveUnresolvedValues(
  deps: CredentialResolutionDeps,
  context: CredentialContext,
  values: Record<string, string>,
  unresolved: string[],
): Promise<void> {
  for (const key of [...unresolved]) {
    try {
      const resolved = await deps.configuredCredentialReferences(context.toolId, [{ key, label: context.labelByKey.get(key) ?? key }], {
        tool: { id: context.toolId, name: context.toolName },
        headers: context.headers,
      });
      if (resolved[key] !== undefined) {
        values[key] = resolved[key];
        unresolved.splice(unresolved.indexOf(key), 1);
      }
    } catch {
      // Leave the key unresolved so the error below names it specifically.
    }
  }
}

function unresolvedCredentialsError(context: CredentialContext, unresolved: string[]): Error {
  return new Error(
    `Could not resolve credentials for tool "${context.toolName}": missing values for `
    + unresolved.map((key) => `${key} (${context.labelByKey.get(key) ?? key})`).join(', ')
    + '. Provide the values or point to existing secrets (secret:<name> or vault://...).',
  );
}

export function createCredentialResolver(deps: CredentialResolutionDeps) {
  async function resolveCredentials(args: ResolveCredentialsArgs): Promise<Record<string, string>> {
    const { credentialRequest, interactionResponse, continuation } = args;
    const { toolId, toolName, missingCredentials } = credentialRequest;
    const context: CredentialContext = {
      toolId,
      toolName,
      missingCredentials,
      labelByKey: new Map<string, string>(missingCredentials.map(({ key, label }) => [key, label])),
      headers: continuation.headers,
    };
    if (interactionResponse) {
      const parsed = deps.parseCredentialResponse(interactionResponse, missingCredentials);
      const { values, unresolved } = await resolveSuppliedValues(deps, context, parsed.values);
      await resolveUnresolvedValues(deps, context, values, unresolved);
      if (unresolved.length > 0) throw unresolvedCredentialsError(context, unresolved);
      return values;
    }
    try {
      return await deps.configuredCredentialReferences(toolId, missingCredentials, {
        tool: { id: toolId, name: toolName },
        headers: continuation.headers,
      });
    } catch {
      return {};
    }
  }
  return { resolveCredentials };
}
