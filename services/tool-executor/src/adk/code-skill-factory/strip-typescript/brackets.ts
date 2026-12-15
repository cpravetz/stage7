import { TS_WHITESPACE } from './constants'

/** Returns the index of the first non-whitespace character at or after `from`. */
export function tsSkipWhitespace(masked: string, from: number): number {
  let index = from
  while (index < masked.length && TS_WHITESPACE.test(masked[index])) index += 1
  return index
}

/**
 * Returns the index just past the balanced bracket group starting at `open`,
 * mixing `<>`, `()`, `{}` and `[]` so a single counter covers object types,
 * tuple types and function types alike.
 */
export function tsConsumeBalanced(masked: string, open: number): number {
  const openers: Record<string, string> = { '<': '>', '(': ')', '{': '}', '[': ']' }
  const closers = Object.values(openers)
  let depth = 0
  let index = open
  while (index < masked.length) {
    const char = masked[index]
    if (char in openers) depth += 1
    else if (closers.includes(char)) {
      depth -= 1
      if (depth === 0) return index + 1
    }
    index += 1
  }
  return index
}

/**
 * Counts the `(` still open at `index`, so the caller can tell a function body
 * `{` from an object-type `{`. Only reached on annotation-sized inputs, so the
 * single pre-pass is cheap enough.
 */
let tsOpenParenMap: Map<number, number> | null = null

export function tsResetOpenParens(): void {
  tsOpenParenMap = null
}

export function tsOpenParens(masked: string, index: number): number {
  if (tsOpenParenMap === null || tsOpenParenMap.size !== masked.length) {
    const map = new Map<number, number>()
    let depth = 0
    for (let i = 0; i < masked.length; i += 1) {
      map.set(i, depth)
      if (masked[i] === '(') depth += 1
      else if (masked[i] === ')') depth -= 1
    }
    tsOpenParenMap = map
  }
  return tsOpenParenMap.get(index) ?? 0
}

/** Resolves every `()`/`[]`/`{}` bracket pair in the masked text. */
export function tsBracketPairs(masked: string): Map<number, number> {
  const closeOf = new Map<number, number>()
  const opens: number[] = []
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index]
    if (char === '(' || char === '[' || char === '{') opens.push(index)
    else if (char === ')' || char === ']' || char === '}') {
      const open = opens.pop()
      if (open !== undefined) closeOf.set(open, index)
    }
  }
  return closeOf
}
