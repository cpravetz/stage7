import { tsBracketPairs, tsSkipWhitespace } from './brackets'
import { tsIsIdentPart, type TypeStripEdit } from './constants'
import { tsIsParamsGroup, tsTypeEnd } from './type-scanner'

function tsCollectParamsGroupEdits(
  masked: string,
  open: number,
  close: number,
  edits: TypeStripEdit[],
): void {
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

/**
 * Parameter annotations, optional markers and return types.
 */
export function tsCollectParamEdits(masked: string, edits: TypeStripEdit[]): void {
  const closeOf = tsBracketPairs(masked)
  for (const [open, close] of closeOf) {
    if (masked[open] !== '(' || !tsIsParamsGroup(masked, open, close)) continue
    tsCollectParamsGroupEdits(masked, open, close, edits)
  }
}
