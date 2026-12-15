/**
 * Serializes plain functions into the sandbox preamble:
 *   const fnName = <source>;
 *   function fnName(...) {...}
 *
 * Functions must not close over module scope — only reference their arguments
 * and the sandbox globals. `createDeclarativeCodeSkill` runs the preamble in
 * the same scope as the serialized handler, so preamble functions are visible
 * to the handler as free identifiers (with matching `declare function ...`
 * lines in the skill file for TypeScript).
 */
export function serPreambleFn(fn: Function): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return "const " + fn.name + " = " + src + ";";
}

/** Serializes a list of helper functions joined by newlines into one preamble string. */
export function serializePreamble(helpers: Function[]): string {
  return helpers.map(serPreambleFn).join("\n");
}

/** Serializes a data object as `const NAME = <json>;`. */
export function serPreambleData(name: string, value: unknown): string {
  return "const " + name + " = " + JSON.stringify(value) + ";";
}
