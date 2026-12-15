import { TS_IDENT_PART, TS_MASK_CHAR, TS_WHITESPACE } from './constants'

type BlankRange = (from: number, to: number) => void

function tsScanLineComment(source: string, index: number): number {
  let end = index
  while (end < source.length && source[end] !== '\n') end += 1
  return end
}

function tsScanBlockComment(source: string, index: number): number {
  let end = index + 2
  while (end < source.length && !(source[end] === '*' && source[end + 1] === '/')) end += 1
  return Math.min(end + 2, source.length)
}

function tsScanQuotedString(source: string, index: number, quote: string): number {
  let end = index + 1
  while (end < source.length) {
    if (source[end] === '\\') {
      end += 2
      continue
    }
    if (source[end] === quote) {
      end += 1
      break
    }
    end += 1
  }
  return end
}

function tsScanTemplate(source: string, index: number, blank: BlankRange): number {
  const len = source.length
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
  return i
}

function tsScanRegex(source: string, index: number): { end: number; closed: boolean } {
  const len = source.length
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
  return { end, closed }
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

  const blank: BlankRange = (from, to) => {
    for (let i = from; i < to; i += 1) out[i] = TS_MASK_CHAR
  }

  const regexAllowed = () => previous === '' || '(,=:[!&|?{};+-*%<>~^'.includes(previous)

  while (index < len) {
    const char = source[index]

    if (char === '/' && source[index + 1] === '/') {
      const end = tsScanLineComment(source, index)
      blank(index, end)
      index = end
      continue
    }

    if (char === '/' && source[index + 1] === '*') {
      const end = tsScanBlockComment(source, index)
      blank(index, end)
      index = end
      previous = ' '
      continue
    }

    if (char === '`') {
      // Blank the literal text but keep `${ ... }` interpolations scannable.
      index = tsScanTemplate(source, index, blank)
      previous = ')'
      continue
    }

    if (char === '"' || char === "'") {
      const end = tsScanQuotedString(source, index, char)
      blank(index, Math.min(end, len))
      index = Math.min(end, len)
      previous = char
      continue
    }

    if (char === '/' && regexAllowed()) {
      const { end, closed } = tsScanRegex(source, index)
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
