import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import { z } from 'zod'
import { type AuthorizationType, DEFAULT_LOCAL_AUTH_KEY, isAuthorizationType } from './auth'
import * as log from './log'

export const DEFAULT_REFRESH_INTERVAL_MS = 60 * 60 * 1000
export const DEFAULT_ENV_MAP_PATH = '.env-map'
export const DEFAULT_DATA_DIR = 'data'
export const CACHED_CONFIG_FILENAME = 'aperture-config.json'
export const LOCAL_AUTH_KEY = DEFAULT_LOCAL_AUTH_KEY

const apertureConfigResponseSchema = z.object({
  config: z.string().min(1),
})

const envMapSchema = z.record(z.string(), z.string())

const providerSchema = z
  .object({
    baseurl: z.string().min(1),
    models: z.array(z.string()).default([]),
    name: z.string().optional(),
    description: z.string().optional(),
    disabled: z.boolean().optional(),
    authorization: z.string().optional(),
    add_headers: z.array(z.string()).optional(),
  })
  .passthrough()

const apertureProvidersSchema = z
  .object({
    providers: z.record(z.string(), providerSchema),
  })
  .passthrough()

const cachedConfigFileSchema = z.object({
  fetchedAt: z.string().datetime(),
  hash: z.string().optional(),
  hujson: z.string().min(1),
})

export type ProviderConfig = {
  id: string
  baseUrl: string
  models: string[]
  name: string
  description: string
  disabled: boolean
  authorization: AuthorizationType
  addHeaders: string[]
}

export type ParsedApertureConfig = {
  providers: Map<string, ProviderConfig>
  fetchedAt: Date
  hujson: string
}

export type EnvMap = Record<string, string>

export type HealthStatus = {
  ok: true
  configFetchedAt: string
  configCachedAt: string | null
  envMapLoadedAt: string
  lastRefreshError: string | null
  apertureReachable: boolean
  providerCount: number
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type ConfigStoreOptions = {
  apertureBaseUrl: string
  dataDir: string
  envMapPath: string
  refreshIntervalMs: number
  fetchImpl?: FetchLike
  now?: () => Date
}

export type ConfigStore = {
  getProvider: (providerId: string) => ProviderConfig | undefined
  listProviders: () => ProviderConfig[]
  getAuthKey: (providerId: string) => string
  getHealth: () => HealthStatus
  refresh: () => Promise<void>
  startBackgroundRefresh: () => void
  stopBackgroundRefresh: () => void
}

type MutableState = {
  config: ParsedApertureConfig
  envMap: EnvMap
  configCachedAt: Date | null
  envMapLoadedAt: Date
  lastRefreshError: string | null
  apertureReachable: boolean
}

export async function createConfigStore(options: ConfigStoreOptions): Promise<ConfigStore> {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => new Date())
  const cachePath = path.join(options.dataDir, CACHED_CONFIG_FILENAME)

  const envMap = await loadEnvMapFile(options.envMapPath)
  const envMapLoadedAt = now()
  log.info('config.env-map.loaded', {
    path: options.envMapPath,
    entryCount: Object.keys(envMap).length,
  })

  const cached = await loadCachedConfigFile(cachePath)
  let config: ParsedApertureConfig
  let configCachedAt: Date | null = null
  const lastRefreshError: string | null = null
  let apertureReachable = false

  if (cached) {
    config = cached
    configCachedAt = cached.fetchedAt
    log.info('config.cache.hit', {
      path: cachePath,
      fetchedAt: cached.fetchedAt.toISOString(),
      providerCount: cached.providers.size,
    })
  } else {
    log.info('config.cache.miss', { path: cachePath })
    const fetched = await fetchApertureConfig({
      apertureBaseUrl: options.apertureBaseUrl,
      fetchImpl,
      now,
    })
    config = fetched
    await writeCachedConfigFile(cachePath, fetched)
    configCachedAt = now()
    apertureReachable = true
    log.info('config.cache.written', {
      path: cachePath,
      providerCount: fetched.providers.size,
    })
  }

  const state: MutableState = {
    config,
    envMap,
    configCachedAt,
    envMapLoadedAt,
    lastRefreshError,
    apertureReachable,
  }

  let timer: ReturnType<typeof setInterval> | undefined

  async function refresh() {
    log.debug('config.refresh.start')
    try {
      const nextEnvMap = await loadEnvMapFile(options.envMapPath)
      state.envMap = nextEnvMap
      state.envMapLoadedAt = now()
      log.debug('config.refresh.env-map', { entryCount: Object.keys(nextEnvMap).length })
    } catch (error) {
      state.lastRefreshError = sanitizeError(error)
      log.warn('config.refresh.env-map.failed', { error: state.lastRefreshError })
      return
    }

    try {
      const fetched = await fetchApertureConfig({
        apertureBaseUrl: options.apertureBaseUrl,
        fetchImpl,
        now,
      })
      state.config = fetched
      await writeCachedConfigFile(cachePath, fetched)
      state.configCachedAt = now()
      state.apertureReachable = true
      state.lastRefreshError = null
      log.info('config.refresh.ok', { providerCount: fetched.providers.size })
    } catch (error) {
      state.apertureReachable = false
      state.lastRefreshError = sanitizeError(error)
      log.warn('config.refresh.aperture.failed', { error: state.lastRefreshError })
    }
  }

  if (cached) {
    log.debug('config.refresh.scheduled-immediate')
    void refresh()
  }

  return {
    getProvider(providerId) {
      return state.config.providers.get(providerId)
    },
    listProviders() {
      return [...state.config.providers.values()]
    },
    getAuthKey(providerId) {
      return state.envMap[providerId] ?? LOCAL_AUTH_KEY
    },
    getHealth() {
      return {
        ok: true,
        configFetchedAt: state.config.fetchedAt.toISOString(),
        configCachedAt: state.configCachedAt?.toISOString() ?? null,
        envMapLoadedAt: state.envMapLoadedAt.toISOString(),
        lastRefreshError: state.lastRefreshError,
        apertureReachable: state.apertureReachable,
        providerCount: state.config.providers.size,
      }
    },
    refresh,
    startBackgroundRefresh() {
      if (timer !== undefined) {
        return
      }

      log.info('config.refresh.timer.start', { intervalMs: options.refreshIntervalMs })
      timer = setInterval(() => {
        void refresh()
      }, options.refreshIntervalMs)

      if (typeof timer === 'object' && 'unref' in timer) {
        timer.unref()
      }
    },
    stopBackgroundRefresh() {
      if (timer === undefined) {
        return
      }

      clearInterval(timer)
      timer = undefined
      log.info('config.refresh.timer.stop')
    },
  }
}

export async function fetchApertureConfig(options: {
  apertureBaseUrl: string
  fetchImpl?: FetchLike
  now?: () => Date
}): Promise<ParsedApertureConfig> {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => new Date())
  const url = new URL('/aperture/config', trimTrailingSlash(options.apertureBaseUrl))
  log.debug('config.aperture.fetch', { url: url.toString() })
  const response = await fetchImpl(url)

  if (!response.ok) {
    throw new Error(`Aperture config request failed with HTTP ${response.status}`)
  }

  const json: unknown = await response.json()
  const body = apertureConfigResponseSchema.parse(json)
  const parsed = parseApertureHuJson(body.config, now())
  log.info('config.aperture.fetched', {
    url: url.toString(),
    providerCount: parsed.providers.size,
    hujsonBytes: body.config.length,
  })
  return parsed
}

export function parseApertureHuJson(hujson: string, fetchedAt = new Date()): ParsedApertureConfig {
  const parseErrors: { error: number; offset: number; length: number }[] = []
  const parsed: unknown = parseJsonc(hujson, parseErrors, {
    allowTrailingComma: true,
    allowEmptyContent: false,
  })

  if (parseErrors.length > 0 || parsed === undefined) {
    throw new Error(`Failed to parse Aperture HuJSON (${parseErrors.length} parse error(s))`)
  }

  const config = apertureProvidersSchema.parse(parsed)
  const providers = new Map<string, ProviderConfig>()

  for (const [id, provider] of Object.entries(config.providers)) {
    const authorizationRaw = provider.authorization ?? 'bearer'
    if (!isAuthorizationType(authorizationRaw)) {
      throw new Error(`Provider "${id}" has unsupported authorization type "${authorizationRaw}"`)
    }

    providers.set(id, {
      id,
      baseUrl: trimTrailingSlash(provider.baseurl),
      models: provider.models,
      name: provider.name ?? '',
      description: provider.description ?? '',
      disabled: provider.disabled === true,
      authorization: authorizationRaw,
      addHeaders: provider.add_headers ?? [],
    })
  }

  return {
    providers,
    fetchedAt,
    hujson,
  }
}

export async function loadEnvMapFile(filePath: string): Promise<EnvMap> {
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    throw new Error(`Missing or unreadable .env-map at ${filePath}: ${sanitizeError(error)}`)
  }

  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    throw new Error(`Invalid .env-map JSON at ${filePath}: ${sanitizeError(error)}`)
  }

  return envMapSchema.parse(json)
}

export function resolveRuntimeOptions(env: NodeJS.ProcessEnv = process.env): ConfigStoreOptions & {
  host: string
  port: number
} {
  if (!env.APERTURE_BASE_URL) {
    throw new Error('APERTURE_BASE_URL not set!')
  }

  return {
    apertureBaseUrl: env.APERTURE_BASE_URL?.trim(),
    dataDir: env.DATA_DIR?.trim() || DEFAULT_DATA_DIR,
    envMapPath: env.ENV_MAP_PATH?.trim() || DEFAULT_ENV_MAP_PATH,
    refreshIntervalMs: parsePositiveInt(env.REFRESH_INTERVAL_MS, DEFAULT_REFRESH_INTERVAL_MS),
    host: env.HOST?.trim() || '0.0.0.0',
    port: parsePositiveInt(env.PORT, 3000),
  }
}

async function loadCachedConfigFile(cachePath: string): Promise<ParsedApertureConfig | null> {
  try {
    const text = await readFile(cachePath, 'utf8')
    const parsed = cachedConfigFileSchema.parse(JSON.parse(text))
    return parseApertureHuJson(parsed.hujson, new Date(parsed.fetchedAt))
  } catch {
    return null
  }
}

async function writeCachedConfigFile(cachePath: string, config: ParsedApertureConfig) {
  await mkdir(path.dirname(cachePath), { recursive: true })
  const payload = JSON.stringify(
    {
      fetchedAt: config.fetchedAt.toISOString(),
      hujson: config.hujson,
    },
    null,
    2
  )
  const tempPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tempPath, payload, 'utf8')
  await rename(tempPath, cachePath)
}

function parsePositiveInt(value: string | undefined, fallback: number) {
  if (value === undefined || value.trim() === '') {
    return fallback
  }

  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, got "${value}"`)
  }

  return parsed
}

function trimTrailingSlash(value: string) {
  return value.replace(/\/+$/, '')
}

function sanitizeError(error: unknown) {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}
