import { CredentialSourceEntry, CredentialEnvKeyMapValue, ExternalActionSkillOptions } from './types'

export type CredentialEnvKeyMap = Record<string, CredentialEnvKeyMapValue> | undefined

export function getEnvVarName(value: CredentialEnvKeyMapValue | undefined, defaultName: string): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && value.envVar) return value.envVar
  return defaultName
}

export function getCredentialSourceEntry(value: CredentialEnvKeyMapValue | undefined, defaultEnvVar: string): CredentialSourceEntry {
  const entry: CredentialSourceEntry = {}
  if (typeof value === 'string') {
    entry.envVar = value
  } else if (value && typeof value === 'object') {
    if (value.envVar) entry.envVar = value.envVar
    if (value.configKey) entry.configKey = value.configKey
    if (value.vaultSecretId) entry.vaultSecretId = value.vaultSecretId
  } else {
    entry.envVar = defaultEnvVar
  }
  return entry
}

export function buildAuthConfig(auth: ExternalActionSkillOptions['auth'], envKeyMap?: CredentialEnvKeyMap): Record<string, unknown> {
  const authType = auth?.type || 'none'
  const config: Record<string, unknown> = { type: authType }

  switch (authType) {
    case 'bearer': {
      const tokenEnv = getEnvVarName(envKeyMap?.token, 'AUTH_TOKEN')
      const accessTokenEnv = getEnvVarName(envKeyMap?.accessToken, 'AUTH_TOKEN')
      if (auth?.token) {
        config.token = '${' + tokenEnv + '}'
      } else if (auth?.accessToken) {
        config.accessToken = '${' + accessTokenEnv + '}'
      } else {
        config.token = '${' + tokenEnv + '}'
      }
      break
    }
    case 'basic': {
      config.username = '${' + getEnvVarName(envKeyMap?.username, 'AUTH_USERNAME') + '}'
      config.password = '${' + getEnvVarName(envKeyMap?.password, 'AUTH_PASSWORD') + '}'
      break
    }
    case 'api_key': {
      config.header = auth?.header || 'X-API-Key'
      config.value = '${' + getEnvVarName(envKeyMap?.apiKey, 'AUTH_API_KEY') + '}'
      break
    }
    case 'custom': {
      if (auth?.headers) {
        config.headers = { ...auth.headers }
      }
      break
    }
  }

  return config
}

export function buildCredentialSource(
  auth: ExternalActionSkillOptions['auth'],
  envKeyMap?: CredentialEnvKeyMap
): Record<string, CredentialSourceEntry> {
  const source: Record<string, CredentialSourceEntry> = {}

  if (!auth || auth.type === 'none') {
    return source
  }

  switch (auth.type) {
    case 'bearer': {
      if (auth.token) {
        source.token = getCredentialSourceEntry(envKeyMap?.token, 'AUTH_TOKEN')
      } else if (auth.accessToken) {
        source.accessToken = getCredentialSourceEntry(envKeyMap?.accessToken, 'AUTH_TOKEN')
      } else {
        source.token = getCredentialSourceEntry(envKeyMap?.token, 'AUTH_TOKEN')
      }
      break
    }
    case 'basic': {
      source.username = getCredentialSourceEntry(envKeyMap?.username, 'AUTH_USERNAME')
      source.password = getCredentialSourceEntry(envKeyMap?.password, 'AUTH_PASSWORD')
      break
    }
    case 'api_key': {
      source.apiKey = getCredentialSourceEntry(envKeyMap?.apiKey, 'AUTH_API_KEY')
      break
    }
  }

  return source
}
