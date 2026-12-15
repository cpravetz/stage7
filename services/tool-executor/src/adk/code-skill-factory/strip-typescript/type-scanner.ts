import { tsConsumeBalanced, tsOpenParens, tsSkipWhitespace } from './brackets'
import { TS_IDENT_START, TS_NOT_PARAMS, tsIsIdentPart } from './constants'

/** True when a type expression, rather than a value, starts at `from`. */
export function tsStartsType(masked: string, from: number): boolean {
  const at = tsSkipWhitespace(masked, from)
  const char = masked[at]
  if (char === undefined) return false
  return TS_IDENT_START.test(char) || "([{<|&'".includes(char)
}

/**
 * Reads a type expression starting at `from` and returns the index just past it.
 * Stops at whatever ends an annotation: `=`, `,`, `;`, a closing bracket, or
 * the `{` that opens a function body.
 */
export function tsTypeEnd(masked: string, from: number): number {
  let index = from
  // Tracked separately so the whitespace between a type and the value that
  // follows it survives: `const x: number = 1` must become `const x = 1`.
  let lastTypeEnd = from

  while (index < masked.length) {
    index = tsSkipWhitespace(masked, index)
    const char = masked[index]

    if (char === undefined) return lastTypeEnd

    // A `{` here opens the function body that follows the annotation, unless
    // a `(` is still open, in which case it is an object type.
    if (char === '{' && tsOpenParens(masked, index) === 0) return lastTypeEnd

    if (char === '(' || char === '[' || char === '<' || char === '{') {
      index = tsConsumeBalanced(masked, index)
      lastTypeEnd = index
      continue
    }

    if (char === '=' && masked[index + 1] === '>') {
      // A function type's return type follows the arrow. The arrow that closes
      // an arrow function's own return type is not part of the type, so stop
      // once there is no unclosed `(` awaiting a return type.
      if (tsOpenParens(masked, index) === 0) return lastTypeEnd
      index += 2
      lastTypeEnd = index
      continue
    }

    if (char === '.' || char === '|' || char === '&') {
      if (!tsStartsType(masked, index + 1)) return lastTypeEnd
      index += 1
      lastTypeEnd = index
      continue
    }

    if (TS_IDENT_START.test(char)) {
      index += 1
      while (tsIsIdentPart(masked[index])) index += 1
      lastTypeEnd = index
      continue
    }

    return lastTypeEnd
  }

  return lastTypeEnd
}

/**
 * Given the `:` that starts a parameter list's return type, finds the token
 * that ends the type: the `=>` of an arrow or the `{` of a function body.
 * Scans rather than reusing tsTypeEnd because a function type's own body must
 * not be swallowed along with the annotation.
 */
export function tsReturnTypeTail(masked: string, from: number): string | undefined {
  let index = from
  while (index < masked.length) {
    const char = masked[index]
    if (char === '(' || char === '[' || char === '{' || char === '<') {
      if (char === '{') return '{'
      index = tsConsumeBalanced(masked, index)
      continue
    }
    if (char === '=' && masked[index + 1] === '>') return '=>'
    if (char === ';' || char === ',') return undefined
    index += 1
  }
  return undefined
}

/** Classifies a parenthesised group: does it hold a function's parameters? */
export function tsIsParamsGroup(masked: string, open: number, close: number): boolean {
  const wordBefore = masked.slice(0, open).match(/([A-Za-z_$][A-Za-z0-9_$]*)\s*$/)?.[1]
  const afterClose = tsSkipWhitespace(masked, close + 1)
  const afterChar = masked[afterClose]

  // `(input: any, ctx: any) =>` and `(input: any): Promise<void> {`
  if (afterChar === '=>') return true
  if (afterChar === ':') {
    const tail = tsReturnTypeTail(masked, afterClose + 1)
    return tail === '=>' || tail === '{'
  }

  // `catch (e: any)`, `for (let i: number = 0; ...)`, `switch (x: T)`.
  if (wordBefore === 'catch' || wordBefore === 'for' || wordBefore === 'switch' || wordBefore === 'with') {
    return true
  }
  if (wordBefore && TS_NOT_PARAMS.has(wordBefore)) return false

  // `async handler(input: any, ctx: any) {` is a method head, not a control
  // statement, because the preceding word is not a keyword.
  if (afterChar === '{' && wordBefore) return true

  return false
}
