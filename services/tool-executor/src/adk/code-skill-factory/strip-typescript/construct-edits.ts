import { tsSkipWhitespace } from './brackets'
import {
  TS_COLLAPSE_REFERENCES,
  TS_DROP_TYPE_ARGS,
  TS_WHITESPACE,
  tsIsIdentPart,
  type TypeStripEdit,
} from './constants'
import { tsTypeEnd } from './type-scanner'

function tsCollectDeclarationEdits(masked: string, edits: TypeStripEdit[]): void {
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
}

function tsCollectAsEdits(masked: string, edits: TypeStripEdit[]): void {
  // `as` assertions, including generic and union types.
  const asPattern = /(^|[^\w$.])[ \t]*as[ \t]+/g
  let asMatch: RegExpExecArray | null
  while ((asMatch = asPattern.exec(masked)) !== null) {
    // `as` carries no value, so take the space in front of it too and leave
    // `value;` rather than `value ;`.
    const start = asMatch.index + (TS_WHITESPACE.test(asMatch[1]) ? 0 : asMatch[1].length)
    edits.push({ start, end: tsTypeEnd(masked, asMatch.index + asMatch[0].length), text: '' })
  }
}

function tsCollectNonNullEdits(masked: string, edits: TypeStripEdit[]): void {
  // Postfix non-null assertions: `value!.field`, `value!`.
  for (let index = 1; index < masked.length; index += 1) {
    if (masked[index] !== '!') continue
    const before = masked[index - 1]
    if (!tsIsIdentPart(before) && before !== ')' && before !== ']') continue
    const after = tsSkipWhitespace(masked, index + 1)
    if (!'.,)]}'.includes(masked[after] ?? '')) continue
    edits.push({ start: index, end: index + 1, text: '' })
  }
}

function tsCollectGenericCallEdits(masked: string, edits: TypeStripEdit[]): void {
  // Generic call arguments: `list.filter<any>(fn)` -> `list.filter(fn)`.
  const genericCall = /([A-Za-z_$][\w$]*)<([^<>;=(){}]*)>\s*\(/g
  let genericMatch: RegExpExecArray | null
  while ((genericMatch = genericCall.exec(masked)) !== null) {
    const before = masked[genericMatch.index - 1] ?? ''
    if (tsIsIdentPart(before) || before === '.' || before === '$') continue
    const angleStart = genericMatch.index + genericMatch[1].length
    edits.push({ start: angleStart, end: angleStart + genericMatch[2].length + 2, text: '' })
  }
}

function tsCollectDropTypeArgEdits(masked: string, edits: TypeStripEdit[]): void {
  // `Array<any>` keeps its runtime meaning, so only the argument list goes.
  const dropArgs = new RegExp(`(^|[^\\w$.])(${TS_DROP_TYPE_ARGS.join('|')})<[^<>]*>`, 'g')
  let dropArgsMatch: RegExpExecArray | null
  while ((dropArgsMatch = dropArgs.exec(masked)) !== null) {
    const start = dropArgsMatch.index + dropArgsMatch[1].length + dropArgsMatch[2].length
    edits.push({ start, end: dropArgsMatch.index + dropArgsMatch[0].length, text: '' })
  }
}

function tsCollectCollapseReferenceEdits(masked: string, edits: TypeStripEdit[]): void {
  // A surviving `Record<string, any>` is not a runtime value, so it collapses.
  // `T[]` is deliberately untouched: it only ever occurs in a type position,
  // which the rules above have already removed.
  const collapse = new RegExp(`(^|[^\\w$.])(${TS_COLLAPSE_REFERENCES.join('|')})<[^<>]*>`, 'g')
  let collapseMatch: RegExpExecArray | null
  while ((collapseMatch = collapse.exec(masked)) !== null) {
    const start = collapseMatch.index + collapseMatch[1].length
    edits.push({ start, end: collapseMatch.index + collapseMatch[0].length, text: 'any' })
  }
}

/** Variable, `as`, non-null, generic-call and surviving-reference edits. */
export function tsCollectConstructEdits(masked: string, edits: TypeStripEdit[]): void {
  tsCollectDeclarationEdits(masked, edits)
  tsCollectAsEdits(masked, edits)
  tsCollectNonNullEdits(masked, edits)
  tsCollectGenericCallEdits(masked, edits)
  tsCollectDropTypeArgEdits(masked, edits)
  tsCollectCollapseReferenceEdits(masked, edits)
}
