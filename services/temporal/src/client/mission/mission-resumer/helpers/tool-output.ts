export function failedToolOutput(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === 'string') {
    try {
      return failedToolOutput(JSON.parse(value), depth + 1);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const output = value as Record<string, unknown>;
  return output.success === false || output.isError === true || output.status === 'failed'
    || (typeof output.error === 'string' && output.error.trim().length > 0)
    || ['output', 'data', 'result'].some((key) => failedToolOutput(output[key], depth + 1));
}

export type FailedToolOutputFn = typeof failedToolOutput;
