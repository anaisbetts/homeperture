import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConfigStore, fetchApertureConfig, loadEnvMapFile, parseApertureHuJson } from './config'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('parseApertureHuJson', () => {
  it('parses comments, trailing commas, and provider fields', () => {
    const config = parseApertureHuJson(`
      {
        // comment
        "providers": {
          "enceladus": {
            "baseurl": "http://enceladus.example:18080/",
            "models": ["main", "cheap",],
            "authorization": "bearer",
            "name": "Enceladus",
            "add_headers": ["X-Test: 1"],
          },
          "disabled-one": {
            "baseurl": "http://disabled.example",
            "models": ["x"],
            "disabled": true,
          },
        },
        "grants": [],
      }
    `)

    expect(config.providers.size).toBe(2)
    const enceladus = config.providers.get('enceladus')
    expect(enceladus).toEqual({
      id: 'enceladus',
      baseUrl: 'http://enceladus.example:18080',
      models: ['main', 'cheap'],
      name: 'Enceladus',
      description: '',
      disabled: false,
      authorization: 'bearer',
      addHeaders: ['X-Test: 1'],
    })
    expect(config.providers.get('disabled-one')?.disabled).toBe(true)
  })

  it('rejects unsupported authorization types', () => {
    expect(() =>
      parseApertureHuJson(`{
        "providers": {
          "bad": {
            "baseurl": "http://example",
            "models": ["m"],
            "authorization": "nope"
          }
        }
      }`)
    ).toThrow(/unsupported authorization type/)
  })
})

describe('loadEnvMapFile', () => {
  it('loads a valid map and fails on missing or invalid files', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, '.env-map')
    await writeFile(filePath, JSON.stringify({ openrouter: 'sk-test' }), 'utf8')

    expect(await loadEnvMapFile(filePath)).toEqual({ openrouter: 'sk-test' })
    await expect(loadEnvMapFile(path.join(dir, 'missing'))).rejects.toThrow(/Missing or unreadable/)
    await writeFile(filePath, '{not-json', 'utf8')
    await expect(loadEnvMapFile(filePath)).rejects.toThrow(/Invalid .env-map JSON/)
  })
})

describe('createConfigStore', () => {
  it('cold-starts from Aperture and writes an atomic cache', async () => {
    const dir = await makeTempDir()
    const envMapPath = path.join(dir, '.env-map')
    await writeFile(envMapPath, '{}', 'utf8')

    const store = await createConfigStore({
      apertureBaseUrl: 'http://aperture.test',
      dataDir: path.join(dir, 'data'),
      envMapPath,
      refreshIntervalMs: 60_000,
      fetchImpl: async () =>
        Response.json({
          config: `{
            "providers": {
              "enceladus": {
                "baseurl": "http://enceladus.example",
                "models": ["main"]
              }
            }
          }`,
        }),
    })

    expect(store.getProvider('enceladus')?.models).toEqual(['main'])
    expect(store.getAuthKey('enceladus')).toBe('-')
    expect(store.getHealth().apertureReachable).toBe(true)

    const cached = await readFile(path.join(dir, 'data', 'aperture-config.json'), 'utf8')
    expect(JSON.parse(cached).hujson).toContain('enceladus')
  })

  it('serves from cache when Aperture is down and refreshes credentials hourly', async () => {
    const dir = await makeTempDir()
    const envMapPath = path.join(dir, '.env-map')
    await writeFile(envMapPath, JSON.stringify({ openrouter: 'old-key' }), 'utf8')
    await mkdir(path.join(dir, 'data'), { recursive: true })
    await writeFile(
      path.join(dir, 'data', 'aperture-config.json'),
      JSON.stringify({
        fetchedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        hujson: `{
          "providers": {
            "openrouter": {
              "baseurl": "https://openrouter.ai/api",
              "models": ["openai/gpt-5.5"],
              "authorization": "bearer"
            }
          }
        }`,
      }),
      'utf8'
    )

    let apertureCalls = 0
    const store = await createConfigStore({
      apertureBaseUrl: 'http://aperture.test',
      dataDir: path.join(dir, 'data'),
      envMapPath,
      refreshIntervalMs: 60_000,
      fetchImpl: async () => {
        apertureCalls += 1
        throw new Error('offline')
      },
    })

    expect(store.getProvider('openrouter')?.id).toBe('openrouter')
    expect(store.getAuthKey('openrouter')).toBe('old-key')
    expect(store.getHealth().ok).toBe(true)

    await writeFile(envMapPath, JSON.stringify({ openrouter: 'new-key' }), 'utf8')
    await store.refresh()

    expect(store.getAuthKey('openrouter')).toBe('new-key')
    expect(store.getHealth().lastRefreshError).toContain('offline')
    expect(apertureCalls).toBeGreaterThan(0)
  })

  it('keeps the previous config when a refresh returns invalid HuJSON', async () => {
    const dir = await makeTempDir()
    const envMapPath = path.join(dir, '.env-map')
    await writeFile(envMapPath, '{}', 'utf8')

    let call = 0
    const store = await createConfigStore({
      apertureBaseUrl: 'http://aperture.test',
      dataDir: path.join(dir, 'data'),
      envMapPath,
      refreshIntervalMs: 60_000,
      fetchImpl: async () => {
        call += 1
        if (call === 1) {
          return Response.json({
            config: `{
              "providers": {
                "enceladus": {
                  "baseurl": "http://enceladus.example",
                  "models": ["main"]
                }
              }
            }`,
          })
        }

        return Response.json({ config: '{ not valid' })
      },
    })

    await store.refresh()
    expect(store.getProvider('enceladus')?.models).toEqual(['main'])
    expect(store.getHealth().lastRefreshError).toBeTruthy()
  })

  it('exits cold start when Aperture is unreachable and no cache exists', async () => {
    const dir = await makeTempDir()
    const envMapPath = path.join(dir, '.env-map')
    await writeFile(envMapPath, '{}', 'utf8')

    await expect(
      createConfigStore({
        apertureBaseUrl: 'http://aperture.test',
        dataDir: path.join(dir, 'data'),
        envMapPath,
        refreshIntervalMs: 60_000,
        fetchImpl: async () => {
          throw new Error('offline')
        },
      })
    ).rejects.toThrow(/offline/)
  })
})

describe('fetchApertureConfig', () => {
  it('reads the documented /aperture/config response shape', async () => {
    const config = await fetchApertureConfig({
      apertureBaseUrl: 'http://aperture.test/',
      fetchImpl: async (input) => {
        expect(String(input)).toBe('http://aperture.test/aperture/config')
        return Response.json({
          config: `{
            "providers": {
              "thalia": {
                "baseurl": "http://thalia.example",
                "models": ["heart"],
                "authorization": "x-api-key"
              }
            }
          }`,
        })
      },
    })

    expect(config.providers.get('thalia')?.authorization).toBe('x-api-key')
  })
})

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'homeperture-'))
  tempDirs.push(dir)
  return dir
}
