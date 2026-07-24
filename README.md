# Homeperture

Local OpenAI-compatible fallback proxy for when Aperture is unreachable.

Homeperture is not a reimplementation of Aperture. It caches Aperture's provider
routing config, pretends to be an OpenAI `/v1` endpoint, and forwards traffic
straight to the configured providers. That keeps local models usable when the
internet is down. It will not help when the remote provider itself is down.

## Behavior

1. On startup, require a valid `.env-map` file.
2. Load the last cached Aperture config from `DATA_DIR` if present, otherwise
   fetch `GET /aperture/config` synchronously and exit if Aperture is down.
3. Refresh Aperture config and reread `.env-map` every hour.
4. Accept fully qualified model ids such as `llama-host/main` or
   `openrouter/anthropic/claude-opus-4.8`.
5. Strip the provider prefix, append the request path to the provider `baseurl`,
   inject credentials from `.env-map`, and stream the upstream response.

Ignored on purpose: grants, quotas, hooks, telemetry, compatibility flags,
pricing, WebSocket realtime, multipart uploads, and retries.

## Routes

| Path | Behavior |
| --- | --- |
| `GET /health` | `200` while routing is possible, including stale-config offline mode |
| `GET /v1/models` | Aperture-shaped short model list from the cached providers |
| `* /v1/*` | JSON body required; routes by `provider/model` |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `APERTURE_BASE_URL` | (no default) | Aperture origin used for `/aperture/config` |
| `DATA_DIR` | `data` | Persistent cache directory |
| `ENV_MAP_PATH` | `.env-map` | Provider credential map |
| `REFRESH_INTERVAL_MS` | `3600000` | Hourly refresh interval |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3000` | Listen port (`PORT=8787 bun run dev`) |
| `LOG_LEVEL` | `debug` | `debug` / `info` / `warn` / `error` |

### `.env-map`

JSON object of `{ "providerId": "authKey" }`. Providers missing from the map
receive `-`, which is enough for the local llama.cpp-style endpoints.

```json
{
  "llama-cpp": "-",
  "vllm-host": "-",
  "openrouter": "sk-or-v1-..."
}
```

Copy [`.env-map.example`](.env-map.example) and fill in real keys. The file is
required at startup and must be valid JSON.

## Local development

```bash
cp .env-map.example .env-map
bun install
bun test
bun check
bun run dev
```

## Docker

Build:

```bash
docker build -t homeperture .
```

Run with a persistent cache volume and a mounted credential map:

```bash
docker run --rm \
  -p 3000:3000 \
  -v homeperture-data:/data \
  -v "$PWD/.env-map:/run/secrets/env-map:ro" \
  -e APERTURE_BASE_URL=https://aperture.my-tailnet.ts.net \
  ghcr.io/<owner>/homeperture:main
```

CI publishes `main`, version tags, and release `latest` images to GHCR.

## Client usage

Point your OpenAI-compatible client at Homeperture only as a fallback when
Aperture is unreachable:

```text
base URL: http://<homeperture-host>:3000/v1
model:    llama-cpp-host/main-model
```
