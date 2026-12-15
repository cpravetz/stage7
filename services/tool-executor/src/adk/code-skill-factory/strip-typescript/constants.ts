/** Placeholder written over every character of a string/template/comment/regex literal. */
export const TS_MASK_CHAR = '\u0000'

export const TS_IDENT_START = /[A-Za-z_$]/
export const TS_IDENT_PART = /[A-Za-z0-9_$]/
export const TS_WHITESPACE = /\s/

/** Keywords whose parenthesised head is never a parameter list. */
export const TS_NOT_PARAMS = new Set([
  'if',
  'while',
  'switch',
  'do',
  'else',
  'return',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'in',
  'of',
  'instanceof',
  'case',
])

/**
 * Type names whose `<...>` argument list can simply be dropped. `Array<any>`
 * becomes `Array`, which is still a real runtime value.
 */
export const TS_DROP_TYPE_ARGS = ['Array', 'ReadonlyArray', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet']

/**
 * Type-only utility generics. A surviving `Record<string, any>` is not a runtime
 * value at all, so it collapses to `any`.
 */
export const TS_COLLAPSE_REFERENCES = [
  'Record',
  'Partial',
  'Required',
  'Readonly',
  'Pick',
  'Omit',
  'Exclude',
  'Extract',
  'NonNullable',
  'ReturnType',
  'Parameters',
  'ConstructorParameters',
  'InstanceType',
  'Awaited',
  'ThisType',
  'Uppercase',
  'Lowercase',
  'Capitalize',
  'Uncapitalize',
]

export interface TypeStripEdit {
  start: number
  end: number
  text: string
}

export function tsIsIdentPart(char: string | undefined): boolean {
  return char !== undefined && TS_IDENT_PART.test(char)
}
