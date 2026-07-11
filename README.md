# KeyKosh Node.js SDK (`@keykosh/sdk`)

Read configuration from your **self-hosted KeyKosh (K2) platform**. Zero runtime
dependencies — uses Node's built-in `fetch` and `node:crypto`. Node 18+.

The SDK talks to **exactly one host — your own platform**. There is no vendor default URL
and no callback home; `baseUrl` is required.

## Install

```bash
npm install @keykosh/sdk
```

## Quick start

```js
import { createClient } from '@keykosh/sdk';

// Reads K2_BASE_URL / K2_TOKEN / K2_ENV from the environment; options override.
const k2 = createClient({
  baseUrl: 'https://k2.acme.com',
  token: process.env.K2_TOKEN,     // SDK token minted in the admin UI → Tokens
  env: 'prod',
  cacheTtlMs: 30_000,              // optional in-memory TTL cache
  offlineCache: true,             // optional last-known-good fallback (~/.k2/cache)
});

const cfg = await k2.getConfiguration();          // full config for the default env
const dbUrl = cfg.getString('db.url', 'jdbc:postgresql://localhost/app');
const debug = cfg.getBoolean('feature.debug', false);

const poolSize = await k2.getProperty('prod', 'pool.size'); // single property
```

## What it does

- **Token-scoped reads** against `GET /api/config/token/{env}/current` and
  `/properties/{key}`, authenticated with `Authorization: Bearer <token>` (and `X-API-Token`).
- **TTL cache** (`cacheTtlMs`) so repeated reads don't hit the network each call; serves the
  last value through a failed refresh.
- **Encrypted offline cache** (`offlineCache: true`, **Pro & Pro+**) — on a successful fetch the resolved
  config is written to disk **AES-256-GCM-encrypted, HMAC-sealed, and TTL-bounded**, with keys
  derived from the SDK token (rotating the token invalidates the snapshot). If the platform is
  unreachable, the last-known-good snapshot is served instead of throwing. Auth/not-found errors
  (401/403/404/421) always surface — they are not availability blips. The on-disk format is
  byte-compatible with the Java SDK's `K2C1` cache. On the FREE tier the server signals
  `offlineCacheAllowed: false` and the SDK skips the cache write.

## Errors

All failures throw `K2Error` with a `statusCode` (HTTP status, or `-1` for transport/config
errors). `err.isAvailabilityError()` is true for transport failures and 5xx.

## Configuration via environment

| Var | Meaning |
|---|---|
| `K2_BASE_URL` | platform URL, e.g. `https://k2.acme.com` |
| `K2_TOKEN` | SDK token (the one secret — never commit it) |
| `K2_ENV` | default environment for the no-arg reads |
| `K2_CACHE_DIR` | offline cache directory (default `~/.k2/cache`) |

## Test

```bash
npm test   # offline-cache crypto + config parsing, no network needed
```
