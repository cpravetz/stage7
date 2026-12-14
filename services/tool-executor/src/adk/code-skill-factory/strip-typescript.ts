/** Placeholder written over every character of a string/template/comment/regex literal. */
const TS_MASK_CHAR = '\u0000'

const TS_IDENT_START = /[A-Za-z_$]/
const TS_IDENT_PART = /[A-Za-z0-9_$]/
const TS_WHITESPACE = /\s/

/** Keywords whose parenthesised head is never a parameter list. */
const TS_NOT_PARAMS = new Set([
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
const TS_DROP_TYPE_ARGS = ['Array', 'ReadonlyArray', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet']

/**
 * Type-only utility generics. A surviving `Record<string, any>` is not a runtime
 * value at all, so it collapses to `any`.
 */
const TS_COLLAPSE_REFERENCES = [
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

interface TypeStripEdit {
  start: number
  end: number
  text: string
}

function tsIsIdentPart(char: string | undefined): boolean {
  return char !== undefined && TS_IDENT_PART.test(char)
}

/**
 * Overwrites the contents of string, template, comment and regex literals with a
 * placeholder, keeping every offset identical. All later scanning runs on the
 * masked text, so handler data containing `": "` or `" as "` can never be
 * mistaken for TypeScript syntax. Template interpolations stay visible because
 * they are real code that can hold casts.
 *
 * Edits are collected as index ranges and applied to the original string, so
 * every literal survives byte for byte.
 */
export function maskTypeScriptLiterals(source: string): string {
  const out = source.split('')
  const len = source.length
  let index = 0
  let previous = ''

  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i += 1) out[i] = TS_MASK_CHAR
  }

  const regexAllowed = () => previous === '' || '(,=:[!&|?{};+-*%<>~^'.includes(previous)

  while (index < len) {
    const char = source[index]

    if (char === '/' && source[index + 1] === '/') {
      let end = index
      while (end < len && source[end] !== '\n') end += 1
      blank(index, end)
      index = end
      continue
    }

    if (char === '/' && source[index + 1] === '*') {
      let end = index + 2
      while (end < len && !(source[end] === '*' && source[end + 1] === '/')) end += 1
      end = Math.min(end + 2, len)
      blank(index, end)
      index = end
      previous = ' '
      continue
    }

    if (char === '`') {
      // Blank the literal text but keep `${ ... }` interpolations scannable.
      blank(index, index + 1)
      let i = index + 1
      while (i < len) {
        if (source[i] === '\\') {
          blank(i, Math.min(i + 2, len))
          i += 2
          continue
        }
        if (source[i] === '`') {
          blank(i, i + 1)
          i += 1
          break
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          blank(i, i + 2)
          i += 2
          let depth = 1
          while (i < len && depth > 0) {
            const inner = source[i]
            if (inner === '\\') {
              i += 2
              continue
            }
            if (inner === '`') {
              // Nested template: skip to its closing backtick, braces and all.
              i += 1
              while (i < len && source[i] !== '`') i += 1
              i += 1
              continue
            }
            if (inner === '{') depth += 1
            else if (inner === '}') {
              depth -= 1
              if (depth === 0) {
                i += 1
                break
              }
            }
            i += 1
          }
          continue
        }
        blank(i, i + 1)
        i += 1
      }
      index = i
      previous = ')'
      continue
    }

    if (char === '"' || char === "'") {
      let end = index + 1
      while (end < len) {
        if (source[end] === '\\') {
          end += 2
          continue
        }
        if (source[end] === char) {
          end += 1
          break
        }
        end += 1
      }
      blank(index, Math.min(end, len))
      index = Math.min(end, len)
      previous = char
      continue
    }

    if (char === '/' && regexAllowed()) {
      let end = index + 1
      let inClass = false
      let closed = false
      while (end < len) {
        const current = source[end]
        if (current === '\\') {
          end += 2
          continue
        }
        if (current === '\n') break
        if (current === '[') inClass = true
        else if (current === ']') inClass = false
        else if (current === '/' && !inClass) {
          closed = true
          end += 1
          while (end < len && TS_IDENT_PART.test(source[end])) end += 1
          break
        }
        end += 1
      }
      // Only consume it when a closing `/` was actually found. Without this a
      // regex carrying flags (`/[a-z]+/g`) leaves the trailing `/` mistaken for
      // division, and a `'` inside its character class then opens a string that
      // swallows the rest of the handler.
      if (closed) {
        blank(index, end)
        index = end
        previous = '/'
        continue
      }
    }

    if (!TS_WHITESPACE.test(char)) previous = char
    index += 1
  }

  return out.join('')
}

/** Returns the index of the first non-whitespace character at or after `from`. */
function tsSkipWhitespace(masked: string, from: number): number {
  let index = from
  while (index < masked.length && TS_WHITESPACE.test(masked[index])) index += 1
  return index
}

/**
 * Returns the index just past the balanced bracket group starting at `open`,
 * mixing `<>`, `()`, `{}` and `[]` so a single counter covers object types,
 * tuple types and function types alike.
 */
function tsConsumeBalanced(masked: string, open: number): number {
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

function tsOpenParens(masked: string, index: number): number {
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

/** True when a type expression, rather than a value, starts at `from`. */
function tsStartsType(masked: string, from: number): boolean {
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
function tsTypeEnd(masked: string, from: number): number {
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
function tsReturnTypeTail(masked: string, from: number): string | undefined {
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
function tsIsParamsGroup(masked: string, open: number, close: number): boolean {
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

/**
 * Removes TypeScript-only syntax from a handler's source text.
 *
 * `createDeclarativeCodeSkill` embeds `handler.toString()` into the generated
 * `sourceCode`, but the executor runs that text as plain JavaScript in a Node
 * child process. Annotations such as `input: any`, `: Promise<void>`,
 * `value as Record<string, any>` or a postfix `!` are not valid JavaScript, so
 * the sandbox dies with a SyntaxError and the skill reports no output at all.
 *
 * The pass is bracket-aware rather than a blanket regex. Literals are masked so
 * string data is never rewritten, and a `:` counts as a type separator only
 * inside a parameter list or after a declared name, so ternaries, object
 * literals, labels and `switch` cases survive untouched.
 */
export const __mask = maskTypeScriptLiterals

export function stripTypeScript(source: string): string {
  const masked = maskTypeScriptLiterals(source)
  const len = masked.length
  const edits: TypeStripEdit[] = []
  tsOpenParenMap = null

  // Resolve every bracket pair so each `(` group can be classified.
  const closeOf = new Map<number, number>()
  const opens: number[] = []
  for (let index = 0; index < len; index += 1) {
    const char = masked[index]
    if (char === '(' || char === '[' || char === '{') opens.push(index)
    else if (char === ')' || char === ']' || char === '}') {
      const open = opens.pop()
      if (open !== undefined) closeOf.set(open, index)
    }
  }

  // Parameter annotations, optional markers and return types.
  for (const [open, close] of closeOf) {
    if (masked[open] !== '(' || !tsIsParamsGroup(masked, open, close)) continue

    let depth = 0
    let pendingTernary = 0
    for (let index = open + 1; index < close; index += 1) {
      const char = masked[index]
      if (char === '(' || char === '[' || char === '{') {
        depth += 1
        continue
      }
      if (char === ')' || char === ']' || char === '}') {
        depth -= 1
        continue
      }
      if (depth !== 0) continue

      if (char === '?') {
        const after = tsSkipWhitespace(masked, index + 1)
        if (masked[after] === ':' && tsIsIdentPart(masked[index - 1])) {
          // `input?: string` — the marker and its type go together.
          edits.push({ start: index, end: tsTypeEnd(masked, after + 1), text: '' })
          continue
        }
        if (masked[after] !== '.' && masked[after] !== '?') pendingTernary += 1
        continue
      }

      if (char === ',' || char === ';') {
        pendingTernary = 0
        continue
      }

      if (char !== ':') continue
      if (pendingTernary > 0) {
        pendingTernary -= 1
        continue
      }
      edits.push({ start: index, end: tsTypeEnd(masked, index + 1), text: '' })
    }

    // `function foo(): Promise<void> {` and `(): void =>`. The annotation
    // edit stops on the `{`, so the space in front of it is preserved.
    const afterClose = tsSkipWhitespace(masked, close + 1)
    if (masked[afterClose] === ':') {
      const typeEnd = tsTypeEnd(masked, afterClose + 1)
      if (typeEnd > afterClose + 1) edits.push({ start: afterClose, end: typeEnd, text: '' })
    }
  }

  // Variable annotations: `const total: number = 0`, `let seen: any`.
  const declaration = /\b(?:const|let|var)\s+[$A-Z_a-z][\w$]*\s*:/g
  let declarationMatch: RegExpExecArray | null
  while ((declarationMatch = declaration.exec(masked)) !== null) {
    const colon = masked.indexOf(':', declarationMatch.index)
    edits.push({ start: colon, end: tsTypeEnd(masked, colon + 1), text: '' })
  }

  // Destructured declarations: `const { a, b }: Config = x`.
  const destructured = /\b(?:const|let|var)\s*(?:\{[^}]*\}|\[[^\]]*\])\s*:/g
  let destructuredMatch: RegExpExecArray | null
  while ((destructuredMatch = destructured.exec(masked)) !== null) {
    const colon = destructuredMatch.index + destructuredMatch[0].length - 1
    edits.push({ start: colon, end: tsTypeEnd(masked, colon + 1), text: '' })
  }

  // `as` assertions, including generic and union types.
  const asPattern = /(^|[^\w$.])[ \t]*as[ \t]+/g
  let asMatch: RegExpExecArray | null
  while ((asMatch = asPattern.exec(masked)) !== null) {
    // `as` carries no value, so take the space in front of it too and leave
    // `value;` rather than `value ;`.
    const start = asMatch.index + (TS_WHITESPACE.test(asMatch[1]) ? 0 : asMatch[1].length)
    edits.push({ start, end: tsTypeEnd(masked, asMatch.index + asMatch[0].length), text: '' })
  }

  // Postfix non-null assertions: `value!.field`, `value!`.
  for (let index = 1; index < len; index += 1) {
    if (masked[index] !== '!') continue
    const before = masked[index - 1]
    if (!tsIsIdentPart(before) && before !== ')' && before !== ']') continue
    const after = tsSkipWhitespace(masked, index + 1)
    if (!'.,)]}'.includes(masked[after] ?? '')) continue
    edits.push({ start: index, end: index + 1, text: '' })
  }

  // Generic call arguments: `list.filter<any>(fn)` -> `list.filter(fn)`.
  const genericCall = /([A-Za-z_$][\w$]*)<([^<>;=(){}]*)>\s*\(/g
  let genericMatch: RegExpExecArray | null
  while ((genericMatch = genericCall.exec(masked)) !== null) {
    const before = masked[genericMatch.index - 1] ?? ''
    if (tsIsIdentPart(before) || before === '.' || before === '$') continue
    const angleStart = genericMatch.index + genericMatch[1].length
    edits.push({ start: angleStart, end: angleStart + genericMatch[2].length + 2, text: '' })
  }

  // `Array<any>` keeps its runtime meaning, so only the argument list goes.
  const dropArgs = new RegExp(`(^|[^\\w$.])(${TS_DROP_TYPE_ARGS.join('|')})<[^<>]*>`, 'g')
  let dropArgsMatch: RegExpExecArray | null
  while ((dropArgsMatch = dropArgs.exec(masked)) !== null) {
    const start = dropArgsMatch.index + dropArgsMatch[1].length + dropArgsMatch[2].length
    edits.push({ start, end: dropArgsMatch.index + dropArgsMatch[0].length, text: '' })
  }

  // A surviving `Record<string, any>` is not a runtime value, so it collapses.
  // `T[]` is deliberately untouched: it only ever occurs in a type position,
  // which the rules above have already removed.
  const collapse = new RegExp(`(^|[^\\w$.])(${TS_COLLAPSE_REFERENCES.join('|')})<[^<>]*>`, 'g')
  let collapseMatch: RegExpExecArray | null
  while ((collapseMatch = collapse.exec(masked)) !== null) {
    const start = collapseMatch.index + collapseMatch[1].length
    edits.push({ start, end: collapseMatch.index + collapseMatch[0].length, text: 'any' })
  }

  if (edits.length === 0) return source

  edits.sort((a, b) => a.start - b.start || b.end - a.end)

  let result = ''
  let cursor = 0
  for (const edit of edits) {
    if (edit.start < cursor) continue
    result += source.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  return result + source.slice(cursor)
}
