import { createHash } from 'node:crypto'
import type { AgentAction } from './types'

export interface ActionFingerprint {
  /** `tool:args-json`; two actions with the same signature are the same action. */
  signature: string
  /** sha256 of the signature; the stable id recorded on receipts. */
  actionKey: string
  /** Stable shape of an action, used to detect semantically repeated no-progress. */
  semanticSignature: string
}

export function keyForSignature(signature: string): string {
  return createHash('sha256').update(signature).digest('hex')
}

export function fingerprintAction(action: AgentAction): ActionFingerprint {
  const signature = `${action.tool}:${JSON.stringify(action.args)}`
  const semanticSignature = `${action.tool}:${JSON.stringify(normalizeActionShape(action.args))}`
  return { signature, actionKey: keyForSignature(signature), semanticSignature }
}

function normalizeActionShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeActionShape)
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((out, key) => {
        out[key] = normalizeActionShape((value as Record<string, unknown>)[key])
        return out
      }, {})
  }
  if (typeof value === 'string') {
    if (/^\d{10,16}$/.test(value)) return '<number>'
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return '<uuid>'
    return '<string>'
  }
  return typeof value
}
