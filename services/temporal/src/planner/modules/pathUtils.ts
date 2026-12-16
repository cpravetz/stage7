export function getValueAtPath(value: unknown, path: PropertyKey[]): unknown {
  return path.reduce<unknown>((current, key) => {
    if (current === null || typeof current !== 'object') return undefined;
    return (current as Record<PropertyKey, unknown>)[key];
  }, value);
}

export function setValueAtPath(value: unknown, path: PropertyKey[], replacement: unknown): void {
  if (path.length === 0) throw new Error('Cannot replace the planner response root as a field value');
  let current = value;
  for (const key of path.slice(0, -1)) {
    if (current === null || typeof current !== 'object') {
      throw new Error(`Cannot locate planner field at ${path.map(String).join('.')}`);
    }
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  if (current === null || typeof current !== 'object') {
    throw new Error(`Cannot locate planner field at ${path.map(String).join('.')}`);
  }
  (current as Record<PropertyKey, unknown>)[path[path.length - 1] as PropertyKey] = replacement;
}

export function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
