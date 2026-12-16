/**
 * The label for the Overview Run button.
 *
 * A Skill that does not name one gets its own name, so the button always says
 * what it will do ("Screen Resume for Role Fit") rather than a generic "Run".
 * An explicit label is always respected, so a Skill can use a shorter imperative
 * phrase where its name is too long to read on a button.
 */
export function resolveActionLabel(skillName: string, explicit?: string): { actionLabel: string } {
  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  if (trimmed) return { actionLabel: trimmed };
  const name = typeof skillName === 'string' ? skillName.trim() : '';
  return { actionLabel: name || 'Run' };
}
