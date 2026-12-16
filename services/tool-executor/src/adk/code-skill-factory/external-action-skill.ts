import { Tool, SchemaRecord, SchemaProperty } from '../../types'
import { ExternalActionSkillOptions, CodeSkillManifest } from './types'
import { buildAuthConfig, buildCredentialSource } from './credential-helpers'
import { createCodeSkill } from './create-code-skill'
import { resolveSchemaVersion } from '../schema-version'

export function createExternalActionSkill(options: ExternalActionSkillOptions): Tool {
  const {
    id,
    name,
    description,
    system,
    action,
    endpoint,
    auth,
    inputSchema,
    outputSchema,
    configSchema,
    bodyField,
    timeoutMs,
    confirmBeforeSend,
    domainKnowledge,
    isSkill,
    emitEvent,
  } = options
  const triggers = options.triggers

  const httpMethod = (endpoint?.method || 'POST').toUpperCase()
  const fixedEndpoint = endpoint?.url || endpoint?.path || ''
  const hasFixedEndpoint = Boolean(fixedEndpoint)
  const endpointConfigKey = endpoint?.configKey ?? null
  const authConfig = buildAuthConfig(auth, auth?.credentialEnvKeyMap)
  const authConfigStr = JSON.stringify(authConfig)
  const resolvedCredentialSource = buildCredentialSource(auth, auth?.credentialEnvKeyMap)

  const timeoutMsValue = timeoutMs !== undefined ? timeoutMs : undefined
  const timeoutCode = timeoutMsValue !== undefined
    ? `controller = new AbortController(); timeoutId = setTimeout(() => controller.abort(), ${timeoutMsValue});`
    : ''
  const fetchSignalProp = timeoutMsValue !== undefined ? 'signal: controller.signal,' : ''
  const clearTimeoutCode = timeoutMsValue !== undefined ? 'clearTimeout(timeoutId);' : ''

  const isGetOrHead = httpMethod === 'GET' || httpMethod === 'HEAD'
  const bodySelectionCode = bodyField !== undefined
    ? `const bodySource = input["${bodyField}"] ?? input;\n    const bodyContent = typeof bodySource === 'string' ? bodySource : JSON.stringify(bodySource);`
    : 'const bodyContent = typeof input === "string" ? input : JSON.stringify(input);'
  const fetchBodyCode = isGetOrHead ? 'undefined' : 'bodyContent'

  const sourceCode = `(async () => {
    const input = typeof __tool_input !== 'undefined' ? __tool_input : {};
    const endpoint = ${JSON.stringify(fixedEndpoint)};
    const endpointConfigKey = ${JSON.stringify(endpointConfigKey)};
    let resolvedEndpoint = endpoint;

    // Endpoint precedence: a fixed URL baked into the Skill, then this Skill's
    // own configuration, then a per-run override.
    if (!resolvedEndpoint && endpointConfigKey) {
      const fromConfig = (typeof __skill_config !== 'undefined' && __skill_config) ? __skill_config[endpointConfigKey] : undefined;
      if (typeof fromConfig === 'string' && fromConfig) resolvedEndpoint = fromConfig;
    }
    if (!resolvedEndpoint && input.endpointUrl) {
      resolvedEndpoint = input.endpointUrl;
    }

    ${bodySelectionCode}

    const result = {
      success: false,
      system: ${JSON.stringify(system)},
      action: ${JSON.stringify(action)},
      request: null,
      response: null,
      error: null
    };

    // Declared outside the try so the catch handler can clear the timer. As a
    // const inside the try it was out of scope there, and referencing it turned
    // every real external failure into a misleading timeout error.
    let controller = null;
    let timeoutId = null;

    try {
      let headers = { "Content-Type": "application/json" };
      const resolved = await __resolveAuth(${authConfigStr});
      if (resolved && resolved.headers) {
        Object.assign(headers, resolved.headers);
      }

      const redactedHeaders = { ...headers };
      if (redactedHeaders.Authorization) redactedHeaders.Authorization = "[REDACTED]";
      if (redactedHeaders["api-key"]) redactedHeaders["api-key"] = "[REDACTED]";

      // Cross-Cutting Principle #2: When endpoint is unconfigured, return honest not-connected contract
      if (!resolvedEndpoint) {
        result.success = false;
        result.request = { input: input, endpoint: resolvedEndpoint, method: ${JSON.stringify(httpMethod)}, headers: redactedHeaders };
        result.response = null;
        result.error = "Not connected: required endpoint is not configured";
        console.log(JSON.stringify(result));
        return result;
      }

      ${timeoutCode}

      const fetchOptions = {
        method: ${JSON.stringify(httpMethod)},
        headers: headers,
        ${fetchSignalProp}
        body: ${fetchBodyCode}
      };

      const res = await fetch(resolvedEndpoint, fetchOptions);

      ${clearTimeoutCode}

      const contentType = res.headers.get("content-type") || "";
      let responseData;
      try {
        if (contentType.includes("application/json")) {
          responseData = await res.json();
        } else {
          const text = await res.text();
          responseData = text ? { text } : null;
        }
      } catch (parseErr) {
        responseData = null;
      }

        result.success = res.ok;
        result.request = { input: input, endpoint: resolvedEndpoint, method: ${JSON.stringify(httpMethod)}, headers: redactedHeaders };
        result.response = { status: res.status, data: responseData };
        result.error = null;

        // Build a minimal, deterministic presentation derived from the external response
        try {
          const present = [];
          const summaryParts = [];
          if (responseData && typeof responseData === 'object') {
            if (responseData.summary) summaryParts.push(String(responseData.summary));
            if (responseData.message) summaryParts.push(String(responseData.message));
          }
          summaryParts.push('Action: ' + ${JSON.stringify(action)});
          summaryParts.push('System: ' + ${JSON.stringify(system)});
          const body = summaryParts.join('\\n');
          present.push({ id: 'external-summary', title: 'External action result', kind: 'text', body });
          result.present = present;
        } catch (e) {
          result.present = [{ id: 'external-summary', title: 'External action result', kind: 'text', body: 'Result available; could not format presentation.' }];
        }

        console.log(JSON.stringify(result));
        return result;
    } catch (err) {
      ${clearTimeoutCode}
      result.success = false;
      result.error = err instanceof Error ? err.message : String(err);
      result.request = { input: input, endpoint: resolvedEndpoint, method: ${JSON.stringify(httpMethod)} };
      result.response = null;
        // Attach an error presentation so the UI can render an honest failure
        try {
          result.present = [{ id: 'external-error', title: 'External action failed', kind: 'text', body: result.error || 'External action failed' }];
        } catch (e) {
          // ignore
        }
        // The sandbox surfaces a Skill's result on stdout, so it has to be
        // printed here or the executor reports "no output".
        console.log(JSON.stringify(result));
        return result;
    }
  })();`

  const manifest: Record<string, unknown> = {
    language: 'javascript',
    entrypoint: 'index.js',
    sourceCode,
    ...(options.manifest || {}),
    system,
    action,
  }

  if (hasFixedEndpoint) {
    manifest.endpoint = {
      url: endpoint?.url,
      path: endpoint?.path,
      method: httpMethod,
    }
  }

  if (endpointConfigKey) {
    manifest.endpointConfigKey = endpointConfigKey
  }

  if (auth && auth.type && auth.type !== 'none') {
    manifest.auth = authConfig
  }

  // Credential sources are now declared inline on each configSchema property
  // (vaultSecretId / envVar / configKey). Merge the resolved credential sources
  // into the configSchema properties so the executor can read them from one place.
  if (configSchema !== undefined || Object.keys(resolvedCredentialSource).length > 0) {
    const mergedConfigSchema: SchemaRecord = {
      type: 'object',
      properties: { ...(configSchema?.properties || {}) },
    }
    const requiredFields = Object.entries(configSchema?.properties ?? {})
      .filter(([, schema]) => (schema as { required?: boolean })?.required === true)
      .map(([field]) => field)
    if (requiredFields.length > 0) {
      mergedConfigSchema.required = requiredFields
    }
    for (const [logicalKey, sourceEntry] of Object.entries(resolvedCredentialSource)) {
      const existing = (mergedConfigSchema.properties as Record<string, SchemaProperty>)[logicalKey] || {}
      mergedConfigSchema.properties = {
        ...mergedConfigSchema.properties,
        [logicalKey]: {
          ...existing,
          type: 'string',
          vaultSecretId: existing.vaultSecretId ?? sourceEntry.vaultSecretId,
          envVar: existing.envVar ?? sourceEntry.envVar,
          configKey: existing.configKey ?? sourceEntry.configKey,
          label: existing.label ?? sourceEntry.label,
          sensitive: existing.sensitive ?? sourceEntry.sensitive,
        },
      }
    }
    manifest.configSchema = mergedConfigSchema
  }

  if (timeoutMs !== undefined) {
    manifest.timeoutMs = timeoutMs
  }

  if (bodyField !== undefined) {
    manifest.bodyField = bodyField
  }

  if (emitEvent !== undefined) {
    manifest.emitEvent = emitEvent
  }

  return createCodeSkill({
    id,
    name,
    description,
    manifest: manifest as Omit<CodeSkillManifest, 'language' | 'entrypoint'>,
    inputSchema: inputSchema || { type: 'object', properties: {} },
    outputSchema: outputSchema || ({
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        system: { type: 'string' },
        action: { type: 'string' },
        request: {
          type: 'object',
          properties: {
            input: { type: 'object' },
            endpoint: { type: 'string' },
            method: { type: 'string' },
            headers: { type: 'object' },
          },
        },
        response: {
          type: 'object',
          properties: {
            status: { type: 'number' },
            data: { type: 'object' },
          },
        },
        error: { type: 'string' },
      },
      required: ['success', 'system', 'action', 'request', 'response', 'error'],
    } as SchemaRecord),
    triggers,
    confirmBeforeSend,
    domainKnowledge,
    isSkill,
    emitEvent,
  })
}
