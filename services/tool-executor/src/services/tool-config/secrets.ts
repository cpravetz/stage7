import { Tool } from '../../types';
import { credentialProvider } from '../CredentialProvider';
import { parseToolOutputJson } from '../../utils/schemaValidator';
import { schemaRecord } from './config';

export function isVaultSecretProperty(schema: Record<string, unknown>): boolean {
  return schema['x-stage7-secret'] === true || (schema.sensitive === true && schema.format === 'password');
}

export function redactSecrets(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    return secrets.reduce((redacted, secret) => redacted.split(secret).join('[REDACTED]'), value);
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secrets));
  const record = schemaRecord(value);
  return record ? Object.fromEntries(Object.entries(record).map(([key, item]) => [key, redactSecrets(item, secrets)])) : value;
}

export async function hydrateSecretInputs(tool: Tool, input: Record<string, unknown>, resolvedValues: string[]): Promise<Record<string, unknown>> {
  const hydrate = async (value: unknown, schemaValue: unknown, path: string): Promise<unknown> => {
    const schema = schemaRecord(schemaValue);
    if (!schema) return value;
    if (isVaultSecretProperty(schema)) {
      if (value === undefined || value === null || value === '') return value;
      if (typeof value !== 'string' || !value.startsWith('vault://')) {
        throw new Error(`Secret input "${path}" must contain a Vault reference`);
      }
      const secretId = value.slice('vault://'.length);
      const plaintext = await credentialProvider.resolve({ vaultSecretId: secretId });
      if (plaintext === undefined) {
        throw new Error(`Vault secret for input "${path}" could not be resolved`);
      }
      resolvedValues.push(plaintext);
      return plaintext;
    }

    if (Array.isArray(value) && schema.items) {
      return Promise.all(value.map((item, index) => hydrate(item, schema.items, `${path}[${index}]`)));
    }
    const valueRecord = schemaRecord(value);
    const properties = schemaRecord(schema.properties);
    if (!valueRecord || !properties) return value;
    const hydrated: Record<string, unknown> = { ...valueRecord };
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(valueRecord, key)) {
        hydrated[key] = await hydrate(valueRecord[key], propertySchema, path ? `${path}.${key}` : key);
      }
    }
    return hydrated;
  };

  const schema = schemaRecord(tool.inputSchema);
  const properties = schemaRecord(schema?.properties);
  if (!properties) return input;
  const hydrated: Record<string, unknown> = { ...input };
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      hydrated[key] = await hydrate(input[key], propertySchema, key);
    }
  }
  return hydrated;
}

export async function storeSecretOutputs(tool: Tool, output: unknown, tenantId: unknown, resolvedValues: string[]): Promise<unknown> {
  const store = async (value: unknown, schemaValue: unknown, path: string): Promise<unknown> => {
    const schema = schemaRecord(schemaValue);
    if (!schema) return value;
    if (isVaultSecretProperty(schema)) {
      if (value === undefined || value === null || value === '') return value;
      if (typeof value !== 'string' || typeof tenantId !== 'string' || !tenantId) {
        throw new Error(`Secret output "${path}" must be a string and the execution must include a tenantId`);
      }
      resolvedValues.push(value);
      return credentialProvider.storeInVault(value, tenantId, `tool-${tool.id}-${path.replace(/[^a-zA-Z0-9_-]/g, '-')}`);
    }

    if (Array.isArray(value) && schema.items) {
      return Promise.all(value.map((item, index) => store(item, schema.items, `${path}[${index}]`)));
    }
    const valueRecord = schemaRecord(value);
    const properties = schemaRecord(schema.properties);
    if (!valueRecord || !properties) return value;
    const redacted: Record<string, unknown> = { ...valueRecord };
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(valueRecord, key)) {
        redacted[key] = await store(valueRecord[key], propertySchema, path ? `${path}.${key}` : key);
      }
    }
    return redacted;
  };

  const schema = schemaRecord(tool.outputSchema);
  const execution = schemaRecord(output);
  if (execution && typeof execution.output === 'string') {
    const parsedOutput = parseToolOutputJson(execution.output);
    if (parsedOutput !== undefined) {
      const storedOutput = await store(parsedOutput, schema, '');
      return { ...execution, output: JSON.stringify(storedOutput) };
    }
  }
  return store(output, schema, '');
}
