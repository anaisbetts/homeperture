export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LogFields = Record<string, string | number | boolean | null | undefined>

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

let minimumLevel: LogLevel = 'debug'

export function setLogLevel(level: LogLevel) {
  minimumLevel = level
}

export function resolveLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = env.LOG_LEVEL?.trim().toLowerCase()
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw
  }

  return 'debug'
}

export function log(level: LogLevel, message: string, fields: LogFields = {}) {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[minimumLevel]) {
    return
  }

  const entry: Record<string, string | number | boolean | null> = {
    ts: new Date().toISOString(),
    level,
    msg: message,
  }

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue
    }

    entry[key] = value
  }

  process.stderr.write(`${JSON.stringify(entry)}\n`)
}

export function debug(message: string, fields?: LogFields) {
  log('debug', message, fields)
}

export function info(message: string, fields?: LogFields) {
  log('info', message, fields)
}

export function warn(message: string, fields?: LogFields) {
  log('warn', message, fields)
}

export function error(message: string, fields?: LogFields) {
  log('error', message, fields)
}
