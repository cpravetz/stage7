import { tsResetOpenParens } from './brackets'
import type { TypeStripEdit } from './constants'
import { tsCollectConstructEdits } from './construct-edits'
import { maskTypeScriptLiterals } from './mask-literals'
import { tsCollectParamEdits } from './param-edits'

function tsApplyEdits(source: string, edits: TypeStripEdit[]): string {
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
export function stripTypeScript(source: string): string {
  const masked = maskTypeScriptLiterals(source)
  const edits: TypeStripEdit[] = []
  tsResetOpenParens()

  tsCollectParamEdits(masked, edits)
  tsCollectConstructEdits(masked, edits)

  return tsApplyEdits(source, edits)
}
