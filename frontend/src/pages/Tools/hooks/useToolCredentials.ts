import { useCallback, useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { ApiError, deleteResource, fetchJSON, putJSON } from '../../../utils/api';
import type { JsonSchema, Tool } from './useTools';

export type CredentialSource = {
  label?: string;
  envVar?: string;
  vaultSecretId?: string;
  configKey?: string;
};

export type ToolCredentialSourceInfo = {
  key: string;
  label: string;
  source: string;
};

export type ToolConfigField = {
  key: string;
  label: string;
  description?: string;
  required: boolean;
  source: string;
  envVar?: string;
  vaultSecretId?: string;
  configKey?: string;
};

export type ToolCredential = ToolConfigField & {
  value: string;
};

export type ToolCredentials = Record<string, string>;

export type Credentials = ToolCredentials;

export type CredentialValue = string;

export type SaveCredentialsInput = Record<string, string>;

export type UseToolCredentialsOptions = {
  enabled?: boolean;
};

export type UseToolCredentialsReturn = {
  credentials: ToolCredentials;
  isLoading: boolean;
  error: string | null;
  saveCredentials: (credentials: SaveCredentialsInput | string, value?: string) => Promise<void>;
  deleteCredentials: (key?: string | string[]) => Promise<void>;
  refetch: () => Promise<void>;
  setCredentials: Dispatch<SetStateAction<ToolCredentials>>;
  updateCredential: (key: string, value: string) => void;
  isSaving: boolean;
  isDeleting: boolean;
  success: string | null;
};

export type UseToolCredentialsResult = UseToolCredentialsReturn;

export function toolCredentialSecretName(toolId: string, field: string): string {
  return `tool:${toolId}:${field}`;
}

export function getToolConfigFields(
  tool: Tool | null | undefined,
): { fields: string[]; required: string[]; properties: Record<string, JsonSchema> } {
  if (!tool) return { fields: [], required: [], properties: {} };
  const schema = (tool.configSchema || (tool.manifest?.configSchema as JsonSchema | undefined) || {}) as JsonSchema;
  const properties =
    schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Object.entries(properties)
    .filter(([, property]) => (property as { required?: unknown } | undefined)?.required === true)
    .map(([field]) => field);
  const fields = Object.keys(properties);
  return { fields, required, properties };
}

export function getToolCredentialSources(tool: Tool): ToolCredentialSourceInfo[] {
  const rawSchema = tool.manifest?.configSchema as
    | { properties?: Record<string, Record<string, unknown>> }
    | undefined;
  const properties = rawSchema?.properties ?? {};
  return Object.entries(properties).flatMap(([key, rawSource]) => {
    if (!rawSource || typeof rawSource !== 'object') return [];
    const schema = rawSource as unknown as CredentialSource;
    const sourceLabel = schema.envVar
      ? `environment variable ${schema.envVar}`
      : schema.vaultSecretId
        ? `Vault secret ${schema.vaultSecretId}`
        : schema.configKey
          ? `tool configuration ${schema.configKey}`
          : 'no configured source';
    return [{ key, label: schema.label || key, source: sourceLabel }];
  });
}

function credentialsFromRecord(value: Record<string, unknown>): ToolCredentials {
  const result: ToolCredentials = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const nested = entry as Record<string, unknown>;
      if (typeof nested.value === 'string') result[key] = nested.value;
      else if (typeof nested.plaintext === 'string') result[key] = nested.plaintext;
    }
  }
  return result;
}

function credentialsFromArray(value: unknown[]): ToolCredentials {
  const result: ToolCredentials = {};
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const key =
      typeof record.key === 'string'
        ? record.key
        : typeof record.name === 'string'
          ? record.name
          : undefined;
    if (!key) continue;
    if (typeof record.value === 'string') result[key] = record.value;
    else if (typeof record.plaintext === 'string') result[key] = record.plaintext;
  }
  return result;
}

function credentialsFromUnknown(value: unknown): ToolCredentials {
  if (Array.isArray(value)) return credentialsFromArray(value);
  if (value && typeof value === 'object') {
    return credentialsFromRecord(value as Record<string, unknown>);
  }
  return {};
}

export function normalizeToolCredentials(data: unknown): ToolCredentials {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return credentialsFromUnknown(data);
  }
  const record = data as Record<string, unknown>;
  for (const key of ['credentials', 'secrets', 'values', 'data']) {
    if (key in record) return credentialsFromUnknown(record[key]);
  }
  return credentialsFromUnknown(record);
}

function isEndpointUnavailable(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 404 || err.status === 405;
  const message = err instanceof Error ? err.message : '';
  return /\b404\b|\b405\b|Not Found|Method Not Allowed/.test(message);
}

async function fetchVaultCredentials(toolId: string): Promise<ToolCredentials> {
  const tool = await fetchJSON<Tool>(
    `/api/tool-executor/tools/${encodeURIComponent(toolId)}`,
  );
  const { fields } = getToolConfigFields(tool);
  const entries = await Promise.all(
    fields.map(async (field) => {
      const name = toolCredentialSecretName(toolId, field);
      try {
        const data = await fetchJSON<{ plaintext: string }>(
          `/api/vault/secrets/name/${encodeURIComponent(name)}/decrypt`,
        );
        return [field, data.plaintext || ''] as const;
      } catch {
        return [field, ''] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}

async function saveVaultCredentials(
  toolId: string,
  values: SaveCredentialsInput,
): Promise<void> {
  for (const [field, value] of Object.entries(values)) {
    if (value === '') continue;
    const name = toolCredentialSecretName(toolId, field);
    try {
      await putJSON(`/api/vault/secrets/name/${encodeURIComponent(name)}`, {
        plaintext: value,
      });
    } catch (err) {
      throw new Error(
        `Failed to save Vault setting "${field}" (${err instanceof Error ? err.message : err})`,
      );
    }
  }
}

async function deleteVaultCredential(toolId: string, field: string): Promise<void> {
  const name = toolCredentialSecretName(toolId, field);
  try {
    const secret = await fetchJSON<{ id: string }>(
      `/api/vault/secrets/name/${encodeURIComponent(name)}`,
    );
    await deleteResource(`/api/vault/secrets/${encodeURIComponent(secret.id)}`);
  } catch (err) {
    if (isEndpointUnavailable(err)) return;
    throw err;
  }
}

export function useToolCredentials(
  toolId?: string | null,
  options?: UseToolCredentialsOptions,
): UseToolCredentialsReturn {
  const enabled = options?.enabled ?? true;
  const [credentials, setCredentials] = useState<ToolCredentials>({});
  const [isLoading, setIsLoading] = useState(() => Boolean(toolId && enabled));
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const loadCredentials = useCallback(async (id: string): Promise<ToolCredentials> => {
    try {
      const data = await fetchJSON<unknown>(
        `/api/tool-executor/tools/${encodeURIComponent(id)}/credentials`,
      );
      return normalizeToolCredentials(data);
    } catch (err) {
      if (isEndpointUnavailable(err)) return fetchVaultCredentials(id);
      throw err;
    }
  }, []);

  const refetch = useCallback(async () => {
    if (!toolId) {
      setCredentials({});
      setIsLoading(false);
      setError(null);
      return;
    }
    setIsLoading(true);
    setError(null);
    setSuccess(null);
    try {
      const data = await loadCredentials(toolId);
      setCredentials(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load credentials');
    } finally {
      setIsLoading(false);
    }
  }, [toolId, loadCredentials]);

  useEffect(() => {
    if (!toolId || !enabled) {
      setCredentials({});
      setIsLoading(false);
      setError(null);
      setSuccess(null);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setSuccess(null);
    setCredentials({});
    loadCredentials(toolId)
      .then((data) => {
        if (!cancelled) setCredentials(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load credentials');
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [toolId, enabled, loadCredentials]);

  const updateCredential = useCallback((key: string, value: string) => {
    setCredentials((prev) => ({ ...prev, [key]: value }));
  }, []);

  const saveCredentials = useCallback(
    async (input: SaveCredentialsInput | string, value?: string) => {
      if (!toolId) {
        setError('No tool selected');
        return;
      }
      const values: SaveCredentialsInput =
        typeof input === 'string' ? { [input]: value ?? '' } : { ...input };
      const toSave: SaveCredentialsInput = Object.fromEntries(
        Object.entries(values).filter(([, entry]) => entry !== ''),
      );
      setIsSaving(true);
      setError(null);
      setSuccess(null);
      try {
        try {
          await putJSON(
            `/api/tool-executor/tools/${encodeURIComponent(toolId)}/credentials`,
            { credentials: toSave },
          );
        } catch (err) {
          if (!isEndpointUnavailable(err)) throw err;
          await saveVaultCredentials(toolId, toSave);
        }
        setCredentials((prev) => ({ ...prev, ...toSave }));
        setSuccess('Credentials saved');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to save credentials');
      } finally {
        setIsSaving(false);
      }
    },
    [toolId],
  );

  const deleteCredentials = useCallback(
    async (keyOrKeys?: string | string[]) => {
      if (!toolId) {
        setError('No tool selected');
        return;
      }
      const explicitKeys =
        keyOrKeys === undefined
          ? undefined
          : Array.isArray(keyOrKeys)
            ? keyOrKeys
            : [keyOrKeys];
      const keys = explicitKeys ?? Object.keys(credentials);
      setIsDeleting(true);
      setError(null);
      setSuccess(null);
      try {
        try {
          const basePath = `/api/tool-executor/tools/${encodeURIComponent(toolId)}/credentials`;
          const path =
            explicitKeys && explicitKeys.length === 1
              ? `${basePath}/${encodeURIComponent(explicitKeys[0])}`
              : basePath;
          await deleteResource(path);
        } catch (err) {
          if (!isEndpointUnavailable(err)) throw err;
          for (const key of keys) {
            await deleteVaultCredential(toolId, key);
          }
        }
        if (explicitKeys) {
          const removed = new Set(explicitKeys);
          setCredentials((prev) =>
            Object.fromEntries(
              Object.entries(prev).filter(([key]) => !removed.has(key)),
            ),
          );
        } else {
          setCredentials({});
        }
        setSuccess('Credentials deleted');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to delete credentials');
      } finally {
        setIsDeleting(false);
      }
    },
    [toolId, credentials],
  );

  return {
    credentials,
    isLoading,
    error,
    saveCredentials,
    deleteCredentials,
    refetch,
    setCredentials,
    updateCredential,
    isSaving,
    isDeleting,
    success,
  };
}

export default useToolCredentials;
