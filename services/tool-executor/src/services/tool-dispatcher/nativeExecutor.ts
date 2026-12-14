import logger from '../../utils/logger';
import {
  createNativeExecutor,
  isResolvableExecutorKey,
  resolveNativeBinding,
  type NativeExecutor,
} from '../ExecutorBindings';
import type { Tool } from '../../types';
import { normalizeNativeResult } from './helpers';

/**
 * Native tools bind in-process: the manifest's `executor` key names an
 * executor class in ExecutorBindings, instantiated here. No code file is
 * loaded — a folder-hosted code tool travels the sandbox path instead.
 */
export function bindNativeExecutor(executorKey: string): NativeExecutor | undefined {
  return isResolvableExecutorKey(executorKey) ? createNativeExecutor(executorKey) : undefined;
}

export async function executeNativeTool(
  tool: Tool,
  input: Record<string, unknown>,
  resolved: Record<string, string | undefined>,
  manifest: Record<string, unknown> | undefined,
): Promise<{ success: true; durationMs?: number; data: Record<string, unknown> } | { success: false; error: string | undefined }> {
  const executorKey = manifest?.executor as string | undefined;
  if (!executorKey) {
    return { success: false, error: 'No executor key in manifest' };
  }

  // Input normalization: shallow-copy input and add camelCase aliases for snake_case keys
  const normalizedInput: Record<string, unknown> = { ...input };
  for (const key of Object.keys(input)) {
    if (key.includes('_')) {
      const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
      if (camelKey !== key) {
        normalizedInput[camelKey] = input[key];
      }
    }
  }

  // Vendor identity is manifest data (the schema requires `vendor` for
  // executor: 'vendor'); no name inference.
  if (executorKey === 'vendor' && normalizedInput.vendor === undefined && typeof manifest?.vendor === 'string') {
    normalizedInput.vendor = manifest.vendor;
  }

  try {
    const executor = bindNativeExecutor(executorKey);
    if (!executor) {
      return { success: false, error: `Native tool '${tool.name}' declares executor '${executorKey}', which is not a resolvable native executor` };
    }

    const result = await executor.execute(normalizedInput, resolved);
    const normalized = normalizeNativeResult(result);
    if (!normalized.success) {
      return { success: false, error: normalized.error };
    }
    return {
      success: true,
      ...(normalized.durationMs !== undefined ? { durationMs: normalized.durationMs } : {}),
      data: normalized.data,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error({ toolId: tool.id, executorKey, error }, 'Native executor failed');
    return { success: false, error };
  }
}

/**
 * Manifest-keyed native dispatch. The binding (payload shape and result
 * mapping) is read from the tool's manifest data — `executor` first, then
 * declared capabilities — never from tool-name substrings. Returns the
 * binding's mapped output verbatim, or null when no binding resolves.
 */
export async function executeManifestKeyedNativeTool(
  tool: Tool,
  input: Record<string, unknown>,
  resolved: Record<string, string | undefined>,
  manifest: Record<string, unknown> | undefined,
  capabilities: string[],
): Promise<Record<string, unknown> | null> {
  const resolvedBinding = resolveNativeBinding(manifest, capabilities);
  if (!resolvedBinding) {
    return null;
  }

  const { key, binding } = resolvedBinding;
  const executor = bindNativeExecutor(key);
  if (!executor) {
    return { output: { error: `No executor bound for ${binding.label} tool '${tool.name}'` } };
  }
  const exec = normalizeNativeResult(
    await executor.execute(binding.buildInput(input, manifest), resolved),
  );
  if (!exec.success) {
    return { output: { error: exec.error } };
  }
  return binding.mapOutput(exec.data);
}
