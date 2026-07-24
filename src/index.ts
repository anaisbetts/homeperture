import { createConfigStore, resolveRuntimeOptions } from './config'
import * as log from './log'
import { createProxyHandler } from './proxy'

const runtime = resolveRuntimeOptions()
log.setLogLevel(log.resolveLogLevel())

log.info('homeperture.starting', {
  host: runtime.host,
  port: runtime.port,
  apertureBaseUrl: runtime.apertureBaseUrl,
  dataDir: runtime.dataDir,
  envMapPath: runtime.envMapPath,
  refreshIntervalMs: runtime.refreshIntervalMs,
  logLevel: log.resolveLogLevel(),
})

const configStore = await createConfigStore({
  apertureBaseUrl: runtime.apertureBaseUrl,
  dataDir: runtime.dataDir,
  envMapPath: runtime.envMapPath,
  refreshIntervalMs: runtime.refreshIntervalMs,
})

configStore.startBackgroundRefresh()

const handler = createProxyHandler({ configStore })

const server = Bun.serve({
  hostname: runtime.host,
  port: runtime.port,
  fetch: handler,
})

log.info('homeperture.listening', {
  url: `http://${server.hostname}:${server.port}`,
  host: server.hostname,
  port: server.port,
  apertureBaseUrl: runtime.apertureBaseUrl,
})

function shutdown(signal: string) {
  log.info('homeperture.shutdown', { signal })
  configStore.stopBackgroundRefresh()
  server.stop(true)
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
