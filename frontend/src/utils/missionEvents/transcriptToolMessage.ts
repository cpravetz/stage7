import { stripInternalReasoning } from './sanitization';

const UNCERTAIN_TOOL_PATTERN =
  /The outcome of tool "([^"]+)" is uncertain; reconcile the recorded action before attempting another operation\.?/i;
const JSON_CANDIDATE_PATTERN = /[\[{]/;
const MACHINE_READABLE_PATTERN = /^\s*[\[{]/;

function isMachineReadable(value: string): boolean {
  return MACHINE_READABLE_PATTERN.test(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJsonCandidate(raw: string): unknown {
  const jsonStart = raw.search(JSON_CANDIDATE_PATTERN);
  const jsonCandidate = jsonStart >= 0 ? raw.slice(jsonStart) : raw;
  if (!isMachineReadable(jsonCandidate)) return undefined;
  try {
    return JSON.parse(jsonCandidate);
  } catch {
    return undefined;
  }
}

function uncertainDetail(record: Record<string, unknown> | undefined): string {
  const output = asRecord(record?.output);
  const candidates = [
    asRecord(output?.output)?.error,
    output?.error,
    record?.error,
    record?.message,
    record?.reason,
    output?.message,
  ];
  for (const candidate of candidates) {
    if (
      typeof candidate === 'string' &&
      candidate.trim() &&
      !MACHINE_READABLE_PATTERN.test(candidate)
    ) {
      return candidate.trim();
    }
  }
  return '';
}

function isUncertainTool(
  uncertainMatch: RegExpMatchArray | null,
  parsed: unknown,
): boolean {
  return Boolean(
    uncertainMatch || asRecord(parsed)?.outcomeUnknown === true,
  );
}

function uncertainToolMessage(
  uncertainMatch: RegExpMatchArray | null,
  parsed: unknown,
): string {
  const record = asRecord(parsed);
  const tool =
    uncertainMatch?.[1] ||
    (typeof record?.tool === 'string' ? record.tool : 'tool');
  const detail = uncertainDetail(record);
  return detail
    ? `The outcome of tool "${tool}" is uncertain; reconcile the recorded action before retrying. ${detail}`
    : `The outcome of tool "${tool}" is uncertain; reconcile the recorded action before retrying.`;
}

function machineReadableToolMessage(raw: string): string {
  try {
    const parsedValue: unknown = JSON.parse(raw);
    const record = asRecord(parsedValue);
    if (record) {
      const tool = record.tool;
      if (tool === '__list_tools') return 'Checking which services are available.';
      if (tool === '__create_tool') return 'Setting up a service for this task.';
      if (typeof tool === 'string' && tool.trim()) {
        return 'Using a configured service to complete the requested step.';
      }
    }
  } catch {
    return 'Working on the requested task.';
  }
  return 'Working on the requested task.';
}

export function friendlyToolMessage(value: string): string {
  const raw = (value || '').trim();
  const uncertainMatch = raw.match(UNCERTAIN_TOOL_PATTERN);
  const parsed = parseJsonCandidate(raw);
  if (isUncertainTool(uncertainMatch, parsed)) {
    return uncertainToolMessage(uncertainMatch, parsed);
  }
  if (!isMachineReadable(raw)) {
    const readable = stripInternalReasoning(raw);
    return readable || 'Working on the requested task.';
  }
  return machineReadableToolMessage(raw);
}
