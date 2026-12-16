import { Tool, SchemaRecord, SchemaProperty, SkillTrigger } from '../../types'

export interface CodeSkillManifest {
  language: 'javascript' | 'typescript' | 'python'
  entrypoint: string
  sourceCode: string
  configSchema?: SchemaRecord
  [key: string]: unknown
}

export interface CreateCodeSkillOptions {
  id: string
  name: string
  description: string
  manifest: Omit<CodeSkillManifest, 'language' | 'entrypoint'> & Partial<Pick<CodeSkillManifest, 'language' | 'entrypoint'>>
  inputSchema: SchemaRecord
  outputSchema: SchemaRecord
  configSchema?: SchemaRecord
  triggers?: SkillTrigger[]
  confirmBeforeSend?: boolean
  sideEffectClass?: 'read' | 'idempotent-write' | 'external-side-effect'
  domainKnowledge?: string
  isSkill?: boolean
  timeoutMs?: number
  schemaVersion?: number
  emitEvent?: string | string[]
}

export interface CredentialSourceEntry {
  envVar?: string
  configKey?: string
  vaultSecretId?: string
  label?: string
  required?: boolean
  sensitive?: boolean
}

export type CredentialEnvKeyMapValue = string | CredentialSourceEntry

export interface ExternalActionSkillOptions {
  id: string
  name: string
  description: string
  system: string
  action: string
  endpoint?: {
    url?: string
    path?: string
    method?: string
    configKey?: string
  }
  auth?: {
    type?: 'bearer' | 'basic' | 'api_key' | 'custom' | 'none'
    token?: string
    accessToken?: string
    username?: string
    password?: string
    header?: string
    value?: string
    apiKey?: string
    headers?: Record<string, string>
    credentialEnvKeyMap?: Record<string, CredentialEnvKeyMapValue>
  }
  inputSchema?: SchemaRecord
  outputSchema?: SchemaRecord
  configSchema?: SchemaRecord
  bodyField?: 'body' | 'payload' | 'record' | string
  triggers?: SkillTrigger[]
  timeoutMs?: number
  manifest?: Record<string, unknown>
  confirmBeforeSend?: boolean
  sideEffectClass?: 'read' | 'idempotent-write' | 'external-side-effect'
  domainKnowledge?: string
  isSkill?: boolean
  emitEvent?: string | string[]
}

export interface DeclarativeSkillOptions {
  schemaVersion?: number
  id: string
  name: string
  description: string
  persistenceEnvVar?: string
  emitEvent?: string | string[]
  configSchema?: SchemaRecord
  endpointConfigKey?: string
  inputSchema: SchemaRecord
  outputSchema: SchemaRecord
  triggers?: SkillTrigger[]
  confirmBeforeSend?: boolean
  sideEffectClass?: 'read' | 'idempotent-write' | 'external-side-effect'
  domainKnowledge?: string
  isSkill?: boolean
  manifest?: Record<string, unknown>
  handler: (input: any, ctx: any) => Promise<any> | any
  preamble?: string
}
