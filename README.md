<p align="center">
  <img src="docs/assets/hero.svg" alt="Fresh-Socket JSON Fetch" width="100%">
</p>

<h1 align="center">Fresh-Socket JSON Fetch</h1>

<p align="center">
  <strong>Reliable JSON fetching for Node jobs that keep dying with <code>fetch failed</code>.</strong><br>
  Fresh socket per attempt, bounded retries, endpoint fallbacks, validation, and useful attempt history.
</p>

<p align="center">
  <img alt="Node >=18" src="https://img.shields.io/badge/node-%3E%3D18-339933">
  <img alt="Dependencies: zero" src="https://img.shields.io/badge/dependencies-zero-blue">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="Tests: node:test" src="https://img.shields.io/badge/tests-node%3Atest-purple">
</p>

---

## The bug this fixes

A daily Node job worked for two weeks, then began failing every morning:

```text
points before: 670 rank: 7807
FAILED: fetch failed
```

The API was not down. `curl` returned HTTP 200. Even Node could fetch the same URL in a fresh process. The pattern only appeared when requests ran back-to-back:

```text
GET /api/points  -> 200 OK
GET /v1/coins    -> TypeError: fetch failed
                    cause: UND_ERR_SOCKET · other side closed

GET /v1/coins    -> 200 OK
GET /v1/coins    -> UND_ERR_SOCKET
GET /v1/coins    -> 200 OK
GET /v1/coins    -> UND_ERR_SOCKET
```

The server or an intermediary was closing the HTTP/1.1 connection after a response, while Node's Undici pool still tried to reuse that socket for the next request. The first write to the dead socket failed before the request reached the API.

The decisive experiment was simple:

| Request pattern | Result |
|---|---:|
| Default pooled fetch: points → coins | 0/3 |
| `Connection: close` only on the second request | 0/3 |
| `Connection: close` on every request | 3/3 |
| Repeated coins requests with fresh connections | 6/6 |

Adding `Connection: close` only to the failing request is not enough: Undici may still start that request on an already-pooled dead socket. Every request in the sequence needs the fresh-connection policy, and a bounded retry covers the remaining transient failures.

## What this tool does

- Sends `Connection: close` by default so each attempt uses a fresh socket.
- Retries network/socket failures, timeouts, HTTP 408/425/429/5xx, invalid JSON, and validation failures.
- Uses exponential backoff with jitter and a hard attempt limit.
- Applies a per-attempt timeout with `AbortController`.
- Can try fallback endpoints when the primary API route is unhealthy.
- Returns attempt history with status, elapsed time, error code, and body snippets.
- Ships as a tiny zero-dependency ESM library plus a CLI.
- Works with any JSON API; the Nilly example below is only one real-world case.

## Quick start

### Library

```js
import { fetchJson } from "fresh-socket-json-fetch";

const coins = await fetchJson(
  "https://testnet.nilly.fun/v1/coins?sort=active&limit=50",
  {
    attempts: 4,
    timeoutMs: 15_000,
    validate: (data) => Array.isArray(data.coins),
  },
);

console.log(coins.coins.length);
```

### With endpoint fallback

```js
import { fetchJsonFrom } from "fresh-socket-json-fetch";

const result = await fetchJsonFrom([
  "https://testnet.nilly.fun/v1/coins?sort=active&limit=50",
  "https://testnet.nilly.fun/api/coins?sort=active&limit=50",
], {
  attemptsPerUrl: 3,
  timeoutMs: 15_000,
  validate: (data) => Array.isArray(data.coins) || Array.isArray(data.rows),
});

console.log(result.url, result.attempts, result.elapsedMs);
```

### CLI

```bash
node src/cli.mjs \
  "https://testnet.nilly.fun/v1/coins?sort=active&limit=50" \
  --fallback "https://testnet.nilly.fun/api/coins?sort=active&limit=50" \
  --attempts 3 \
  --path coins.0.symbol \
  --verbose
```

Example output:

```json
"NLRHYB"
```

Attempt diagnostics go to stderr, so stdout remains clean JSON for scripts.

## How it works

```mermaid
flowchart TD
    A[Start JSON request] --> B[Attempt with Connection: close]
    B --> C{Response received?}
    C -->|No: socket error / timeout| D{Attempts left?}
    C -->|HTTP 429 or 5xx| D
    C -->|HTTP 4xx definitive| E[Fail immediately]
    C -->|HTTP 200| F{Valid JSON + validation?}
    F -->|No| D
    F -->|Yes| G[Return data + history]
    D -->|Yes| H[Backoff with jitter]
    H --> B
    D -->|No| I[Throw ResilientFetchError with history]
```

The fresh-connection policy is intentionally boring. It trades a small amount of connection-setup overhead for a large reduction in mysterious failures in cron jobs, testnet routines, indexers, webhook pollers, and other low-frequency automation.

## API

### `fetchJson(url, options)`

Returns parsed JSON data.

### `fetchJsonDetailed(url, options)`

Returns:

```js
{
  data,
  status,
  headers,
  url,
  attempts,
  elapsedMs,
  history
}
```

### `fetchJsonFrom(urls, options)`

Tries each endpoint with `attemptsPerUrl` attempts and returns the first successful detailed result. If every endpoint fails, the thrown error includes each endpoint's failure history.

### Options

| Option | Default | Meaning |
|---|---:|---|
| `attempts` | `4` | Maximum attempts for one URL |
| `attemptsPerUrl` | `2` | Attempts per fallback URL in `fetchJsonFrom` |
| `timeoutMs` | `15000` | Per-attempt timeout |
| `baseDelayMs` | `400` | Initial retry delay |
| `maxDelayMs` | `5000` | Maximum retry delay before jitter |
| `freshConnection` | `true` | Send `Connection: close` unless caller set a connection header |
| `retryStatuses` | `408,425,429,500,502,503,504` | HTTP statuses worth retrying |
| `retryInvalidJson` | `true` | Retry malformed/truncated JSON |
| `validate(data, response)` | none | Return `false` to retry semantically invalid JSON |
| `onAttempt(info)` | none | Observe each attempt for logs/metrics |
| `fetchImpl` | global `fetch` | Inject Undici, a proxy-aware fetch, or a test double |
| `headers` | JSON accept | Extra request headers |
| `random` | `Math.random` | Injectable jitter source for deterministic tests |

Any other options are passed through to `fetch`, including `method`, `body`, and `headers`.

## Real-world verification

The failure was reproduced against the Nilly testnet API before the fix:

- Default sequence `points → coins`: **0/3 successful**.
- Fresh-connection sequence: **3/3 successful**.
- After packaging the helper, five consecutive `points → coins` sequences all succeeded.
- A live example returned 50 active coins on the first attempt.

The local test suite covers:

- Fresh-connection header behavior.
- Recovery from `UND_ERR_SOCKET` / “other side closed”.
- Retry after HTTP 503 and invalid JSON.
- No retry for a definitive HTTP 404.
- Per-attempt timeout history.
- Endpoint fallback.

Run it with:

```bash
npm test
```

## When to use fresh connections

Use the default for:

- Cron jobs and scheduled automations.
- Testnet and airdrop routines.
- Pollers that fetch a handful of JSON endpoints.
- Jobs where correctness matters more than connection reuse.
- APIs behind proxies or CDNs that close idle sockets aggressively.

Consider `freshConnection: false` for high-throughput services where connection pooling is a deliberate performance feature and the upstream is known to handle keep-alive correctly. Retries and timeouts still apply.

## Proxy note

Node's built-in `fetch` does not automatically honor `HTTP_PROXY` / `HTTPS_PROXY` in every runtime configuration. If your environment requires an explicit proxy, pass a proxy-aware `fetchImpl` from Undici or run Node with your platform's supported proxy configuration. Fresh sockets fix stale pooled connections; they do not replace proxy routing where a proxy is mandatory.

## Troubleshooting

### `UND_ERR_SOCKET · other side closed`

This is the stale-socket pattern. Keep `freshConnection: true` on **all** requests to that host, not only the request that failed. If it still occurs, inspect `error.history` to see whether attempts are failing at different times or every attempt is being reset.

### HTTP 200 but validation keeps failing

Log the response shape once. APIs often change `{ coins: [...] }` to `{ rows: [...] }`, or wrap data in `{ data: ... }`. Use a fallback endpoint only after confirming the alternate response shape.

### Retries make a job too slow

Reduce `attempts`, lower `timeoutMs`, or set `freshConnection: false` for a known-healthy internal service. Do not remove the timeout: an unbounded fetch is how a one-minute cron becomes a stuck process.

### The API returns 429

Respect the provider's rate limit. This helper retries 429 with backoff, but it is not a license to hammer an API. Increase delays or reduce polling frequency.

## Project layout

```text
fresh-socket-json-fetch/
├── src/
│   ├── resilient-fetch.mjs   # library
│   └── cli.mjs               # fresh-json CLI
├── test/
│   └── resilient-fetch.test.mjs
├── examples/
│   └── nilly-coins.mjs
├── docs/assets/hero.svg
├── package.json
└── README.md
```

## License

MIT. Use it in cron jobs, testnet pilots, dashboards, and anywhere else a dead pooled socket should not be allowed to ruin the morning.
