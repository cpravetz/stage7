/**
 * Rewrites CommonJS import references back to bare identifiers.
 *
 * A handler (or preamble assembled from imported functions) that calls an
 * imported binding is transpiled by tsc/ts-jest into the CJS form
 * `(0, career_http_1.getJson)(url)` — and bare references into
 * `career_helpers_1.careerRuntimeConfig`, and same-module exported
 * consts are referenced as `exports.careerRuntimeConfig`. None of those
 * namespaces exists in the sandboxed program, where the preamble declares
 * the same names directly.
 * The `(0, ns_1.name)` callee wrapper and the `ns_1.` qualifier are both
 * artifacts of that transpilation only, so they are stripped here. Code
 * that never references an import is untouched.
 */
export function desugarSandboxImports(source: string): string {
  return source
    .replace(/\(0,\s*[A-Za-z_$][\w$]*_1\.([A-Za-z_$][\w$]*)\)/g, '$1')
    .replace(/\b[A-Za-z_$][\w$]*_1\.([A-Za-z_$][\w$]*)/g, '$1')
    .replace(/\bexports\.([A-Za-z_$][\w$]*)/g, '$1')
}
