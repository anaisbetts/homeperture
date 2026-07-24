export const DEFAULT_LOCAL_AUTH_KEY = '-'

export const AUTHORIZATION_TYPES = ['bearer', 'x-api-key', 'x-goog-api-key', 'hec', 'cf-aig-authorization'] as const

export type AuthorizationType = (typeof AUTHORIZATION_TYPES)[number]

export function isAuthorizationType(value: string): value is AuthorizationType {
  return (AUTHORIZATION_TYPES as readonly string[]).includes(value)
}

export function applyProviderCredential(headers: Headers, authorization: AuthorizationType, authKey: string) {
  headers.delete('authorization')
  headers.delete('x-api-key')
  headers.delete('x-goog-api-key')
  headers.delete('cf-aig-authorization')

  switch (authorization) {
    case 'bearer':
      headers.set('authorization', `Bearer ${authKey}`)
      break
    case 'x-api-key':
      headers.set('x-api-key', authKey)
      break
    case 'x-goog-api-key':
      headers.set('x-goog-api-key', authKey)
      break
    case 'hec':
      headers.set('authorization', `Splunk ${authKey}`)
      break
    case 'cf-aig-authorization':
      headers.set('cf-aig-authorization', `Bearer ${authKey}`)
      break
    default: {
      const exhaustiveCheck: never = authorization
      return exhaustiveCheck
    }
  }
}

export function parseAddHeader(entry: string): { name: string; value: string } | null {
  const separator = entry.indexOf(':')
  if (separator <= 0) {
    return null
  }

  const name = entry.slice(0, separator).trim()
  const value = entry.slice(separator + 1).trim()
  if (name.length === 0) {
    return null
  }

  return { name, value }
}
