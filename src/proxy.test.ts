import { describe, expect, it } from 'bun:test'
import type { AuthorizationType } from './auth'
import type { ConfigStore, HealthStatus, ProviderConfig } from './config'
import { createProxyHandler, listModels, splitQualifiedModel } from './proxy'

describe('splitQualifiedModel', () => {
  it('splits provider and short model including nested openrouter ids', () => {
    expect(splitQualifiedModel('enceladus/main')).toEqual({
      providerId: 'enceladus',
      shortModel: 'main',
    })
    expect(splitQualifiedModel('openrouter/anthropic/claude-opus-4.8')).toEqual({
      providerId: 'openrouter',
      shortModel: 'anthropic/claude-opus-4.8',
    })
    expect(splitQualifiedModel('main')).toBeNull()
    expect(splitQualifiedModel('/main')).toBeNull()
    expect(splitQualifiedModel('enceladus/')).toBeNull()
  })
})

describe('createProxyHandler', () => {
  it('lists models in the Aperture shape and skips disabled providers', () => {
    const store = fakeStore([
      provider({
        id: 'enceladus',
        models: ['main', 'cheap'],
        name: 'Enceladus',
      }),
      provider({
        id: 'broken',
        models: ['x'],
        disabled: true,
      }),
    ])

    const listed = listModels(store)
    expect(listed.object).toBe('list')
    expect(listed.data).toHaveLength(2)
    expect(listed.data[0]).toMatchObject({
      id: 'main',
      owned_by: 'ts-llm-proxy',
      metadata: { provider: { id: 'enceladus', name: 'Enceladus', description: '' } },
    })
  })

  it('rewrites fully qualified models and injects bearer credentials', async () => {
    const upstream = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url)
        expect(url.pathname).toBe('/v1/chat/completions')
        expect(url.searchParams.get('foo')).toBe('1')
        expect(request.headers.get('authorization')).toBe('Bearer sk-test')
        expect(request.headers.get('x-test')).toBe('yes')
        const body = await request.json()
        expect(body).toEqual({
          model: 'anthropic/claude-opus-4.8',
          messages: [{ role: 'user', content: 'hi' }],
        })
        return Response.json({ ok: true })
      },
    })

    try {
      const store = fakeStore(
        [
          provider({
            id: 'openrouter',
            baseUrl: `http://127.0.0.1:${upstream.port}`,
            models: ['anthropic/claude-opus-4.8'],
            addHeaders: ['X-Test: yes'],
          }),
        ],
        { openrouter: 'sk-test' }
      )
      const handler = createProxyHandler({ configStore: store })
      const response = await handler(
        new Request(`http://homeperture.test/v1/chat/completions?foo=1`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer client-key',
          },
          body: JSON.stringify({
            model: 'openrouter/anthropic/claude-opus-4.8',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        })
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
    } finally {
      upstream.stop(true)
    }
  })

  it('supports every authorization header style', async () => {
    const cases: Array<{ authorization: AuthorizationType; header: string; value: string }> = [
      { authorization: 'bearer', header: 'authorization', value: 'Bearer key' },
      { authorization: 'x-api-key', header: 'x-api-key', value: 'key' },
      { authorization: 'x-goog-api-key', header: 'x-goog-api-key', value: 'key' },
      { authorization: 'hec', header: 'authorization', value: 'Splunk key' },
      { authorization: 'cf-aig-authorization', header: 'cf-aig-authorization', value: 'Bearer key' },
    ]

    for (const testCase of cases) {
      const upstream = Bun.serve({
        port: 0,
        fetch: async (request) => {
          expect(request.headers.get(testCase.header)).toBe(testCase.value)
          return new Response('ok')
        },
      })

      try {
        const store = fakeStore(
          [
            provider({
              id: 'p',
              baseUrl: `http://127.0.0.1:${upstream.port}`,
              authorization: testCase.authorization,
              models: ['m'],
            }),
          ],
          { p: 'key' }
        )
        const handler = createProxyHandler({ configStore: store })
        const response = await handler(
          new Request('http://homeperture.test/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'p/m', messages: [] }),
          })
        )
        expect(response.status).toBe(200)
      } finally {
        upstream.stop(true)
      }
    }
  })

  it('streams SSE bodies unchanged', async () => {
    const upstream = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('data: {"delta":"a"}\n\ndata: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        }),
    })

    try {
      const store = fakeStore([
        provider({
          id: 'enceladus',
          baseUrl: `http://127.0.0.1:${upstream.port}`,
          models: ['main'],
        }),
      ])
      const handler = createProxyHandler({ configStore: store })
      const response = await handler(
        new Request('http://homeperture.test/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'enceladus/main', stream: true }),
        })
      )

      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(await response.text()).toBe('data: {"delta":"a"}\n\ndata: [DONE]\n\n')
    } finally {
      upstream.stop(true)
    }
  })

  it('returns OpenAI-shaped errors for invalid routing cases', async () => {
    const store = fakeStore([
      provider({ id: 'enceladus', baseUrl: 'http://127.0.0.1:9', models: ['main'] }),
      provider({ id: 'disabled', baseUrl: 'http://127.0.0.1:9', models: ['x'], disabled: true }),
    ])
    const handler = createProxyHandler({ configStore: store })

    const websocket = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        headers: { upgrade: 'websocket' },
      })
    )
    expect(websocket.status).toBe(400)

    const missingModel = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      })
    )
    expect(missingModel.status).toBe(400)
    expect(await missingModel.json()).toMatchObject({
      error: { param: 'model', message: expect.stringContaining('fully qualified') },
    })

    const unqualified = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'main' }),
      })
    )
    expect(unqualified.status).toBe(400)

    const unknown = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'missing/main' }),
      })
    )
    expect(unknown.status).toBe(404)

    const disabled = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'disabled/x' }),
      })
    )
    expect(disabled.status).toBe(404)

    const nonJson = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'nope',
      })
    )
    expect(nonJson.status).toBe(400)
  })

  it('returns 502 when the selected provider cannot connect', async () => {
    const store = fakeStore([
      provider({
        id: 'enceladus',
        baseUrl: 'http://127.0.0.1:1',
        models: ['main'],
      }),
    ])
    const handler = createProxyHandler({
      configStore: store,
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED')
      },
    })

    const response = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'enceladus/main', messages: [] }),
      })
    )

    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({
      error: { code: 'upstream_error' },
    })
  })

  it('propagates client cancellation', async () => {
    const store = fakeStore([
      provider({
        id: 'enceladus',
        baseUrl: 'http://example.invalid',
        models: ['main'],
      }),
    ])
    const controller = new AbortController()
    controller.abort()
    const handler = createProxyHandler({
      configStore: store,
      fetchImpl: async (_input, init) => {
        if (init?.signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError')
        }

        return new Response('ok')
      },
    })

    const response = await handler(
      new Request('http://homeperture.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'enceladus/main', messages: [] }),
        signal: controller.signal,
      })
    )

    expect(response.status).toBe(499)
  })

  it('serves health while Aperture is offline', async () => {
    const store = fakeStore(
      [provider({ id: 'enceladus', models: ['main'] })],
      {},
      {
        apertureReachable: false,
        lastRefreshError: 'offline',
      }
    )
    const handler = createProxyHandler({ configStore: store })
    const response = await handler(new Request('http://homeperture.test/health'))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      apertureReachable: false,
      lastRefreshError: 'offline',
    })
  })
})

function provider(partial: Partial<ProviderConfig> & Pick<ProviderConfig, 'id'>): ProviderConfig {
  return {
    id: partial.id,
    baseUrl: partial.baseUrl ?? 'http://127.0.0.1:9',
    models: partial.models ?? [],
    name: partial.name ?? '',
    description: partial.description ?? '',
    disabled: partial.disabled ?? false,
    authorization: partial.authorization ?? 'bearer',
    addHeaders: partial.addHeaders ?? [],
  }
}

function fakeStore(
  providers: ProviderConfig[],
  envMap: Record<string, string> = {},
  healthOverrides: Partial<HealthStatus> = {}
): ConfigStore {
  const map = new Map(providers.map((entry) => [entry.id, entry]))
  return {
    getProvider(providerId) {
      return map.get(providerId)
    },
    listProviders() {
      return [...map.values()]
    },
    getAuthKey(providerId) {
      return envMap[providerId] ?? '-'
    },
    getHealth() {
      return {
        ok: true,
        configFetchedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        configCachedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        envMapLoadedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        lastRefreshError: null,
        apertureReachable: true,
        providerCount: map.size,
        ...healthOverrides,
      }
    },
    async refresh() {},
    startBackgroundRefresh() {},
    stopBackgroundRefresh() {},
  }
}
