/**
 * Skill output utilities — functions for handling skill execution output.
 */

export function handlerResult(output: unknown): Record<string, unknown> | undefined {
  if (typeof output !== 'object' || output === null) return undefined;
  const envelope = output as Record<string, unknown>;
  if (typeof envelope.output !== 'string') return envelope;
  try {
    const parsed: unknown = JSON.parse(envelope.output);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function skillOutputWithFailedWrites(
  skillOutput: unknown,
  failureText: string,
): unknown {
  if (!skillOutput || typeof skillOutput !== 'object') return skillOutput;
  const envelope = skillOutput as { output?: unknown };
  if (typeof envelope.output !== 'string') return skillOutput;
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.output);
  } catch {
    return skillOutput;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return skillOutput;

  const honest = parsed as Record<string, unknown>;
  honest.success = false;
  honest.status = 'error';
  honest.error = failureText;
  honest.emittedEvents = [];
  honest.present = [
    {
      id: 'store-write-failed',
      kind: 'text',
      title: 'Save did not complete',
      body: `${failureText}. The data was not persisted remotely — please retry; if it keeps failing, contact support.`,
    },
  ];
  return { ...(skillOutput as Record<string, unknown>), output: JSON.stringify(honest) };
}
