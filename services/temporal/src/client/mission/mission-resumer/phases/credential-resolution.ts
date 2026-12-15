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

export function createCredentialResolver(deps: CredentialResolutionDeps) {
  const { parseCredentialResponse, configuredCredentialReferences } = deps;

  async function resolveCredentials(args: ResolveCredentialsArgs): Promise<Record<string, string>> {
    const { credentialRequest, interactionResponse, continuation } = args;
    const { toolId, toolName, missingCredentials } = credentialRequest;
    const labelByKey = new Map<string, string>(missingCredentials.map(({ key, label }) => [key, label]));

    if (interactionResponse) {
      const parsed = parseCredentialResponse(interactionResponse, missingCredentials);
      const values: Record<string, string> = {};
      const unresolved: string[] = [];

      for (const { key } of missingCredentials) {
        const supplied = parsed.values[key];
        if (supplied === undefined) {
          unresolved.push(key);
          continue;
        }
        if (/^secret:/i.test(supplied)) {
          const secretName = supplied.slice('secret:'.length);
          const resolved = await configuredCredentialReferences(toolId, [{ key, label: labelByKey.get(key) ?? key }], {
            candidateNames: { [key]: [secretName] },
            tool: { id: toolId, name: toolName },
            headers: continuation.headers,
          });
          values[key] = resolved[key];
        } else {
          values[key] = supplied;
        }
      }

      for (const key of [...unresolved]) {
        try {
          const resolved = await configuredCredentialReferences(toolId, [{ key, label: labelByKey.get(key) ?? key }], {
            tool: { id: toolId, name: toolName },
            headers: continuation.headers,
          });
          if (resolved[key] !== undefined) {
            values[key] = resolved[key];
            unresolved.splice(unresolved.indexOf(key), 1);
          }
        } catch {
          // Leave the key unresolved so the error below names it specifically.
        }
      }

      if (unresolved.length > 0) {
        throw new Error(
          `Could not resolve credentials for tool "${toolName}": missing values for `
          + unresolved.map((key) => `${key} (${labelByKey.get(key) ?? key})`).join(', ')
          + '. Provide the values or point to existing secrets (secret:<name> or vault://...).',
        );
      }
      return values;
    }

    try {
      return await configuredCredentialReferences(toolId, missingCredentials, {
        tool: { id: toolId, name: toolName },
        headers: continuation.headers,
      });
    } catch {
      return {};
    }
  }

  return { resolveCredentials };
}
