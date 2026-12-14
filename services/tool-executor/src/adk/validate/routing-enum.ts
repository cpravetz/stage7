import type { RoutingEnumContext } from './types';

/**
 * Routing enums (checklist §3).
 *
 * These are the property names that used to make a Skill pick an operation from
 * a dropdown. What matters is not the spelling but the shape: a property whose
 * values are a closed list of *what the Skill should do*, rather than a value in
 * the domain. `priority` and `format` are domain values and stay.
 */
const ROUTING_ENUM_KEYS = new Set(['operation', 'mode', 'action', 'op', 'operationType', 'actionType', 'intent']);

export function walkSchema(node: unknown, pathParts: string[], ctx: RoutingEnumContext): void {
  if (Array.isArray(node)) {
    node.forEach((entry, index) => walkSchema(entry, [...pathParts, String(index)], ctx));
    return;
  }
  if (typeof node !== 'object' || node === null) return;

  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const next = [...pathParts, key];
    if (ROUTING_ENUM_KEYS.has(key)) {
      const enumValues = (value as any)?.enum;
      const isClosedList =
        Array.isArray(enumValues) && enumValues.length > 1 && enumValues.every((entry: unknown) => typeof entry === 'string');
      const isSelect = key === 'action' || key === 'mode' || key === 'operation' || key === 'op';

      if (isClosedList && isSelect) {
        ctx.findings.push({
          rule: 'no-routing-enum',
          severity: 'error',
          assistantId: ctx.assistantId,
          location: `${ctx.path}.${next.join('.')}`,
          message:
            `"${key}" is a routing enum (${(enumValues as string[]).join(', ')}). ` +
            'Split the distinct operations into single-purpose lower-order tools and let the higher-order Skill select among them from the request.',
        });
      } else if (isClosedList) {
        ctx.findings.push({
          rule: 'no-routing-enum',
          severity: 'error',
          assistantId: ctx.assistantId,
          location: `${ctx.path}.${next.join('.')}`,
          message: `"${key}" declares a closed list of behaviours; express the choice as separate lower-order tools instead.`,
        });
      }
    }
    walkSchema(value, next, ctx);
  }
}
