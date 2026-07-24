import { applyProviderCredential, parseAddHeader } from './auth'
import type { ConfigStore, FetchLike, ProviderConfig } from './config'
import * as log from './log'
import { openAIErrorResponse } from './openai-errors'

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
])

export type ProxyHandlerOptions = {
  configStore: ConfigStore
  fetchImpl?: FetchLike
}

export function createProxyHandler(options: ProxyHandlerOptions) {
  const fetchImpl = options.fetchImpl ?? fetch

  return async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const startedAt = Date.now()
    log.debug('http.request', {
      method: request.method,
      path: url.pathname,
      search: url.search || undefined,
    })

    let response: Response
    try {
      response = await routeRequest({
        request,
        url,
        configStore: options.configStore,
        fetchImpl,
      })
    } catch (error) {
      log.error('http.unhandled', {
        method: request.method,
        path: url.pathname,
        error: errorMessage(error),
        durationMs: Date.now() - startedAt,
      })
      throw error
    }

    log.info('http.response', {
      method: request.method,
      path: url.pathname,
      status: response.status,
      durationMs: Date.now() - startedAt,
    })
    return response
  }
}

async function routeRequest(options: {
  request: Request
  url: URL
  configStore: ConfigStore
  fetchImpl: FetchLike
}): Promise<Response> {
  const { request, url } = options

  if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    log.warn('http.websocket.rejected', { path: url.pathname })
    return openAIErrorResponse(400, 'WebSocket upgrades are not supported by Homeperture')
  }

  if (url.pathname === '/health') {
    const health = options.configStore.getHealth()
    log.debug('http.health', {
      providerCount: health.providerCount,
      apertureReachable: health.apertureReachable,
      lastRefreshError: health.lastRefreshError,
    })
    return Response.json(health)
  }

  if (!url.pathname.startsWith('/v1/') && url.pathname !== '/v1') {
    log.warn('http.unknown-path', { path: url.pathname })
    return openAIErrorResponse(404, `Unknown path: ${url.pathname}`)
  }

  if (request.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/v1/models/')) {
    const listed = listModels(options.configStore)
    log.info('http.models', { modelCount: listed.data.length })
    return Response.json(listed)
  }

  return proxyProviderRequest({
    request,
    url,
    configStore: options.configStore,
    fetchImpl: options.fetchImpl,
  })
}

export function listModels(configStore: ConfigStore) {
  const created = Math.floor(Date.now() / 1000)
  const data: Array<{
    id: string
    object: 'model'
    created: number
    metadata: {
      provider: {
        id: string
        name: string
        description: string
      }
    }
    owned_by: 'ts-llm-proxy'
  }> = []

  for (const provider of configStore.listProviders()) {
    if (provider.disabled) {
      continue
    }

    for (const modelId of provider.models) {
      data.push({
        id: modelId,
        object: 'model',
        created,
        metadata: {
          provider: {
            id: provider.id,
            name: provider.name,
            description: provider.description,
          },
        },
        owned_by: 'ts-llm-proxy',
      })
    }
  }

  return {
    object: 'list' as const,
    data,
  }
}

export function splitQualifiedModel(model: string): { providerId: string; shortModel: string } | null {
  const separator = model.indexOf('/')
  if (separator <= 0 || separator === model.length - 1) {
    return null
  }

  return {
    providerId: model.slice(0, separator),
    shortModel: model.slice(separator + 1),
  }
}

async function proxyProviderRequest(options: {
  request: Request
  url: URL
  configStore: ConfigStore
  fetchImpl: FetchLike
}): Promise<Response> {
  const contentType = options.request.headers.get('content-type') ?? ''
  if (
    options.request.method !== 'GET' &&
    options.request.method !== 'HEAD' &&
    !contentType.includes('application/json')
  ) {
    return openAIErrorResponse(400, 'Homeperture only accepts JSON request bodies for routed /v1 endpoints', {
      param: 'content-type',
    })
  }

  let rawBody: string | undefined
  let bodyObject: Record<string, unknown> | undefined
  let provider: ProviderConfig | undefined
  let shortModel: string | undefined

  if (options.request.method !== 'GET' && options.request.method !== 'HEAD') {
    rawBody = await options.request.text()
    log.debug('proxy.body.read', {
      method: options.request.method,
      path: options.url.pathname,
      bytes: rawBody.length,
      contentType,
    })
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      log.warn('proxy.body.invalid-json', { path: options.url.pathname })
      return openAIErrorResponse(400, 'Request body must be valid JSON')
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn('proxy.body.not-object', { path: options.url.pathname })
      return openAIErrorResponse(400, 'Request body must be a JSON object')
    }

    bodyObject = parsed as Record<string, unknown>
    const model = bodyObject.model
    if (typeof model !== 'string' || model.trim() === '') {
      log.warn('proxy.model.missing', { path: options.url.pathname })
      return openAIErrorResponse(400, 'Fallback routing requires a fully qualified provider/model id', {
        param: 'model',
        code: 'model_not_found',
      })
    }

    const split = splitQualifiedModel(model.trim())
    if (!split) {
      log.warn('proxy.model.unqualified', { model: model.trim() })
      return openAIErrorResponse(400, 'Model must be fully qualified as provider/model', {
        param: 'model',
        code: 'model_not_found',
      })
    }

    provider = options.configStore.getProvider(split.providerId)
    if (!provider) {
      log.warn('proxy.provider.unknown', { providerId: split.providerId, model: model.trim() })
      return openAIErrorResponse(404, `Unknown provider "${split.providerId}"`, {
        param: 'model',
        code: 'model_not_found',
      })
    }

    if (provider.disabled) {
      log.warn('proxy.provider.disabled', { providerId: provider.id, model: model.trim() })
      return openAIErrorResponse(404, `Provider "${provider.id}" is disabled`, {
        param: 'model',
        code: 'model_not_found',
      })
    }

    shortModel = split.shortModel
    bodyObject = { ...bodyObject, model: shortModel }
    rawBody = JSON.stringify(bodyObject)
    log.info('proxy.route', {
      providerId: provider.id,
      shortModel,
      qualifiedModel: model.trim(),
      authorization: provider.authorization,
      baseUrl: provider.baseUrl,
    })
  }

  if (!provider) {
    log.warn('proxy.model.required', { method: options.request.method, path: options.url.pathname })
    return openAIErrorResponse(400, 'Fallback routing requires a fully qualified provider/model id', {
      param: 'model',
      code: 'model_not_found',
    })
  }

  const upstreamUrl = buildUpstreamUrl(provider.baseUrl, options.url)
  const headers = buildUpstreamHeaders({
    request: options.request,
    provider,
    authKey: options.configStore.getAuthKey(provider.id),
    hasBody: rawBody !== undefined,
  })

  log.debug('proxy.upstream.request', {
    providerId: provider.id,
    method: options.request.method,
    upstream: upstreamUrl.toString(),
    hasBody: rawBody !== undefined,
    bodyBytes: rawBody?.length ?? 0,
  })

  const upstreamStartedAt = Date.now()
  let upstream: Response
  try {
    upstream = await options.fetchImpl(upstreamUrl, {
      method: options.request.method,
      headers,
      body: rawBody,
      signal: options.request.signal,
      redirect: 'manual',
    })
  } catch (error) {
    if (options.request.signal.aborted) {
      log.info('proxy.upstream.cancelled', {
        providerId: provider.id,
        upstream: upstreamUrl.toString(),
        durationMs: Date.now() - upstreamStartedAt,
      })
      return openAIErrorResponse(499, 'Client cancelled the request')
    }

    log.error('proxy.upstream.unreachable', {
      providerId: provider.id,
      upstream: upstreamUrl.toString(),
      error: errorMessage(error),
      durationMs: Date.now() - upstreamStartedAt,
    })
    return openAIErrorResponse(502, `Upstream provider "${provider.id}" is unreachable: ${errorMessage(error)}`, {
      code: 'upstream_error',
    })
  }

  log.info('proxy.upstream.response', {
    providerId: provider.id,
    upstream: upstreamUrl.toString(),
    status: upstream.status,
    durationMs: Date.now() - upstreamStartedAt,
    contentType: upstream.headers.get('content-type') ?? undefined,
  })

  const responseHeaders = new Headers()
  upstream.headers.forEach((value, key) => {
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      return
    }

    responseHeaders.set(key, value)
  })

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  })
}

function buildUpstreamUrl(baseUrl: string, requestUrl: URL) {
  const upstream = new URL(baseUrl)
  const basePath = upstream.pathname.replace(/\/+$/, '')
  const requestPath = requestUrl.pathname
  upstream.pathname = `${basePath}${requestPath}`
  upstream.search = requestUrl.search
  return upstream
}

function buildUpstreamHeaders(options: {
  request: Request
  provider: ProviderConfig
  authKey: string
  hasBody: boolean
}) {
  const headers = new Headers()

  options.request.headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower)) {
      return
    }

    if (
      lower === 'authorization' ||
      lower === 'x-api-key' ||
      lower === 'x-goog-api-key' ||
      lower === 'cf-aig-authorization'
    ) {
      return
    }

    headers.set(key, value)
  })

  applyProviderCredential(headers, options.provider.authorization, options.authKey)

  for (const entry of options.provider.addHeaders) {
    const parsed = parseAddHeader(entry)
    if (!parsed) {
      continue
    }

    headers.set(parsed.name, parsed.value)
  }

  if (options.hasBody && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }

  return headers
}

function errorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}
