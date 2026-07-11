# KeyKosh Node.js SDK — User Manual

`@keykosh/sdk` reads configuration from your **self-hosted KeyKosh (K2) platform**.
It is a zero-dependency, ESM-only package for **Node 18+** that uses only the Node
built-ins `fetch` and `node:crypto`.

The SDK talks to **exactly one host — your own platform**. There is no vendor default
URL and no callback home: `baseUrl` is always required.

---

## Table of contents

1. [Installation](#1-installation)
2. [Quick start](#2-quick-start)
3. [Creating a client](#3-creating-a-client)
4. [Reading configuration](#4-reading-configuration)
5. [Typed access](#5-typed-access)
6. [Configuration reference](#6-configuration-reference)
7. [Error handling](#7-error-handling)
8. [Offline / last-known-good behavior](#8-offline--last-known-good-behavior)
9. [CommonJS vs ESM](#9-commonjs-vs-esm)
10. [Docker / environment-variable usage](#10-docker--environment-variable-usage)
11. [Troubleshooting](#11-troubleshooting)

---

## 1. Installation

```bash
npm install @keykosh/sdk
```

Requirements:

- **Node.js 18 or newer** (the SDK relies on the global `fetch` and the modern
  `node:crypto` API).
- An SDK **token**, minted in the K2 admin UI under **Tokens**. The token is scoped
  to an organization/app and grants read access to that app's environments.
- The **base URL** of your K2 platform (e.g. `http://localhost:8080` for a local
  install, or `https://k2.acme.com` in production).

---

## 2. Quick start

```js
import { createClient } from '@keykosh/sdk';

// Options override the K2_BASE_URL / K2_TOKEN / K2_ENV environment variables.
const k2 = createClient({
  baseUrl: 'https://k2.acme.com',
  token: process.env.K2_TOKEN,   // SDK token minted in the admin UI → Tokens
  env: 'prod',                   // default environment for no-arg reads
  cacheTtlMs: 30_000,            // optional in-memory TTL cache
  offlineCache: true,            // optional last-known-good fallback (~/.k2/cache)
});

// Full configuration for the default environment.
const cfg = await k2.getConfiguration();
const dbUrl = cfg.getString('db.url', 'jdbc:postgresql://localhost/app');
const debug = cfg.getBoolean('feature.debug', false);
const poolMax = cfg.getNumber('pool.size', 10);

// A single property (explicit environment).
const region = await k2.getProperty('prod', 'aws.region');
```

---

## 3. Creating a client

There are two ways to construct a client.

### `createClient(options?)` — recommended

Merges your options over environment variables, so you can bootstrap entirely from
the environment in a container:

```js
import { createClient } from '@keykosh/sdk';

// Everything from env: K2_BASE_URL, K2_TOKEN, K2_ENV.
const k2 = createClient();

// Or override selectively.
const k2b = createClient({ env: 'staging' });
```

Precedence: an explicit option **always wins** over the matching environment
variable. `baseUrl` falls back to `K2_BASE_URL`, `token` to `K2_TOKEN`, `env` to
`K2_ENV`.

### `new K2Client(options)` — explicit

```js
import { K2Client } from '@keykosh/sdk';

const k2 = new K2Client({
  baseUrl: 'http://localhost:8080',
  token: 'k2_live_…',
  env: 'dev',
  requestTimeoutMs: 10_000,
  cacheTtlMs: 30_000,
  offlineCache: true,
});
```

`new K2Client` does **not** read environment variables — pass everything explicitly.
The constructor validates that `baseUrl` and `token` are present (throwing `K2Error`
otherwise) and strips any trailing slash from `baseUrl`.

---

## 4. Reading configuration

### `getConfiguration(environment?) → Promise<K2Configuration>`

Fetches the full, resolved configuration for an environment live over the network.
If `environment` is omitted, the client's default (`env` / `K2_ENV`) is used; with no
default configured it throws `K2Error`.

```js
const cfg = await k2.getConfiguration();        // default env
const stg = await k2.getConfiguration('staging'); // explicit env
```

On success, and when `offlineCache` is enabled and the server permits it, the
resolved config is written to the encrypted on-disk cache. On an **availability**
failure (transport error or 5xx) with `offlineCache` enabled, the last-known-good
snapshot is returned instead of throwing. See
[section 8](#8-offline--last-known-good-behavior).

### `getCachedConfiguration(environment?) → Promise<K2Configuration>`

Same result as `getConfiguration`, but backed by the **in-memory TTL cache** when
`cacheTtlMs > 0`:

- If a cached entry for the environment is still fresh, it is returned without a
  network call.
- Otherwise it re-fetches, stores the result with a fresh expiry, and returns it.
- If the refresh fails **but** a previous (now-stale) entry exists, that stale
  entry is served rather than failing.

With no `cacheTtlMs` set, this method is identical to `getConfiguration`.

```js
// First call fetches; subsequent calls within 30 s are served from memory.
const cfg = await k2.getCachedConfiguration('prod');
```

### `getProperty(environment, key) → Promise<unknown>`

Reads a single property value directly from
`GET /api/config/token/{env}/properties/{key}`. Returns `undefined` when the
property is unset. `environment` is required here (no default fallback).

```js
const size = await k2.getProperty('prod', 'pool.size');
```

### `getString(environment, key, fallback?) → Promise<string | undefined>`

Convenience wrapper over `getProperty` that coerces the value to a string, returning
`fallback` when the property is `undefined`/`null`.

```js
const region = await k2.getString('prod', 'aws.region', 'us-east-1');
```

---

## 5. Typed access

`getConfiguration` / `getCachedConfiguration` return a **`K2Configuration`** — a typed
view over the property map. All getters take an optional fallback returned when the
key is missing (`undefined`/`null`).

| Method | Returns | Notes |
|---|---|---|
| `has(key)` | `boolean` | Whether the key is present. |
| `getString(key, fallback?)` | `string \| undefined` | `String(value)` coercion. |
| `getNumber(key, fallback?)` | `number \| undefined` | `Number(value)`; returns `fallback` if `NaN`. |
| `getBoolean(key, fallback?)` | `boolean \| undefined` | `true` for boolean `true` or the string `"true"` (case-insensitive). |
| `toObject()` | `Record<string, unknown>` | A shallow copy of the raw property map. |

Properties are also readable directly:

```js
const cfg = await k2.getConfiguration('prod');

cfg.environment;              // "prod"
cfg.properties['db.url'];     // raw value
cfg.metadata;                 // server-provided metadata map

cfg.has('feature.debug');            // true / false
cfg.getString('db.url');             // string
cfg.getNumber('pool.size', 10);      // number, 10 if unset/NaN
cfg.getBoolean('feature.debug', false); // boolean
const all = cfg.toObject();          // plain object snapshot
```

---

## 6. Configuration reference

### `K2ClientOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `baseUrl` | `string` | — (**required**) | Your platform URL, e.g. `http://localhost:8080` or `https://k2.acme.com`. Trailing slashes are stripped. No vendor default. Falls back to `K2_BASE_URL` via `createClient`. |
| `token` | `string` | — (**required**) | The SDK token minted in the admin UI → Tokens. The one secret — never commit it. Falls back to `K2_TOKEN` via `createClient`. |
| `env` | `string` | `undefined` | Default environment used by the no-arg `getConfiguration` / `getCachedConfiguration`. Falls back to `K2_ENV` via `createClient`. If unset, no-arg reads throw. |
| `requestTimeoutMs` | `number` | `10000` | Per-request timeout in milliseconds. On timeout the request is aborted and surfaces as an availability `K2Error` (`statusCode -1`). |
| `cacheTtlMs` | `number` | `undefined` | Enables the in-memory TTL cache used by `getCachedConfiguration`. `0` or unset disables it. |
| `offlineCache` | `boolean \| OfflineConfigCache` | `undefined` | `true` ⇒ enable the encrypted on-disk last-known-good cache at the default location. Pass a custom `OfflineConfigCache` instance to control the directory/TTL. Falsy ⇒ disabled. |

### `OfflineConfigCacheOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `cacheDir` | `string` | `~/.k2/cache` (or `$K2_CACHE_DIR`) | Directory for the encrypted snapshot files (`config-<env>.json.enc`). Created with `0700` where supported. |
| `ttlMillis` | `number` | `86400000` (24 h) | How long a snapshot stays valid. `<= 0` means "never expire". |

### Environment variables

| Var | Read by | Meaning |
|---|---|---|
| `K2_BASE_URL` | `createClient` | Platform URL, e.g. `https://k2.acme.com`. |
| `K2_TOKEN` | `createClient` | SDK token (the one secret — never commit it). |
| `K2_ENV` | `createClient` | Default environment for the no-arg reads. |
| `K2_CACHE_DIR` | `OfflineConfigCache.defaultDir()` | Offline cache directory (default `~/.k2/cache`). |

### The `offlineCacheAllowed` compatibility flag

The encrypted offline cache is available on **every tier** — current platform
versions send `offlineCacheAllowed: true` on all tiers, including Free. The flag
remains in the `/current` response for compatibility with older platform builds:

- `offlineCacheAllowed: false` (older platform build) ⇒ the SDK **skips the cache
  write** even when `offlineCache` is enabled locally.
- Flag `true` **or absent** ⇒ the SDK honors your own `offlineCache` setting
  (absent is treated as allowed for back-compat).

You do not configure this — the server drives it. Reads from an existing snapshot are
not affected by the flag; only the write-on-success is gated.

---

## 7. Error handling

All failures throw **`K2Error`** (exported from the package):

```js
import { K2Error } from '@keykosh/sdk';

try {
  const cfg = await k2.getConfiguration('prod');
} catch (err) {
  if (err instanceof K2Error) {
    console.error(`K2 error (status ${err.statusCode}): ${err.message}`);
    if (err.isAvailabilityError()) {
      // transient — platform unreachable or 5xx; safe to retry / degrade
    } else {
      // auth / not-found / host — a real problem to fix
    }
    if (err.cause) console.error('caused by:', err.cause);
  }
}
```

### `K2Error` shape

| Member | Type | Meaning |
|---|---|---|
| `message` | `string` | Human-readable description including the failing path. |
| `statusCode` | `number` | HTTP status from the platform, or `-1` for a transport/configuration error. |
| `cause` | `unknown` (optional) | The underlying error (e.g. the network error, or a JSON parse error). |
| `isAvailabilityError()` | `boolean` | `true` for transport failures (`-1`) and 5xx — the cases eligible for offline-cache fallback. |

### Status codes you'll see

| `statusCode` | Meaning | Availability? |
|---|---|---|
| `-1` | Transport/config error — DNS failure, connection refused, timeout, bad `baseUrl`, JSON parse failure, or a construction error (missing `baseUrl`/`token`). | Yes |
| `401` / `403` | Token rejected — bad/expired token or wrong environment scope. | No |
| `404` | Config not found for that environment/key. | No |
| `421` | Host not licensed — `baseUrl` host doesn't match the platform's licensed public host (`K2_PUBLIC_HOST`). | No |
| `5xx` | Platform-side failure. | Yes |

Auth/not-found/host errors (401/403/404/421) **always surface** — they are real
problems, not availability blips, so they are never masked by the offline cache.

---

## 8. Offline / last-known-good behavior

When `offlineCache` is enabled, the SDK keeps a **last-known-good** snapshot on disk
so your app can keep booting when the platform is briefly unreachable.

**On a successful `getConfiguration`:** the resolved property map is written to
`<cacheDir>/config-<env>.json.enc` (unless the server signals
`offlineCacheAllowed: false`).

**On a failed `getConfiguration`:** if the failure is an **availability** error
(`isAvailabilityError()` — transport or 5xx) and a valid snapshot exists, that
snapshot is returned instead of throwing. Auth/not-found/host errors still throw.

### At-rest security

Each snapshot file is:

- **Encrypted** with AES-256-GCM,
- **Integrity-sealed** with HMAC-SHA256,
- **TTL-bounded** (default 24 h; `ttlMillis <= 0` ⇒ never expire),

with both keys **derived from the SDK token**. Consequences:

- **Rotating the token invalidates every snapshot** — a file written under one token
  cannot be read under another (it fails the integrity check and is refused).
- A **tampered** file fails the HMAC check and is refused.
- A **stale** file (past its TTL) is refused.

In every refusal case `load()` returns `null` (a warning is written to `stderr`);
it never throws. Writes are best-effort and also never throw — a cache-write failure
must not break your application.

### Binary format (`K2C1`)

The on-disk format is **byte-compatible** with the Java and Python SDKs' `K2C1`
cache, so the same directory can be shared across languages:

```
magic("K2C1")[4] · expiresAt[8 BE] · iv[12] · ciphertextLen[4 BE] · ciphertext[N] · hmac[32]
```

where `ciphertext = AES-256-GCM(plaintext) || 16-byte GCM tag`, and the HMAC covers
everything before it. **Do not change this format** — it is a cross-SDK contract.

### Using `OfflineConfigCache` directly

Usually you just set `offlineCache: true`. For custom directory/TTL, construct one:

```js
import { K2Client, OfflineConfigCache } from '@keykosh/sdk';

const cache = new OfflineConfigCache({
  cacheDir: '/var/lib/myapp/k2-cache',
  ttlMillis: 60 * 60 * 1000, // 1 hour
});

const k2 = new K2Client({
  baseUrl: process.env.K2_BASE_URL,
  token: process.env.K2_TOKEN,
  env: 'prod',
  offlineCache: cache,
});
```

---

## 9. CommonJS vs ESM

`@keykosh/sdk` is **ESM-only** (`"type": "module"`), matching Node 18+ norms.

### ESM (native)

```js
import { createClient, K2Client, K2Configuration, OfflineConfigCache, K2Error } from '@keykosh/sdk';
```

### CommonJS

There is no CommonJS build. From a CommonJS project (`require`), load it with a
**dynamic `import()`**, which returns a Promise for the ES module:

```js
// index.cjs
async function main() {
  const { createClient } = await import('@keykosh/sdk');
  const k2 = createClient({ baseUrl: process.env.K2_BASE_URL, token: process.env.K2_TOKEN, env: 'prod' });
  const cfg = await k2.getConfiguration();
  console.log(cfg.toObject());
}
main().catch((e) => { console.error(e); process.exit(1); });
```

`require('@keykosh/sdk')` will **not** work — use `await import(...)`. If your project
can, prefer converting it to ESM (`"type": "module"`) and using `import`.

### TypeScript

Type definitions ship in the package (`index.d.ts`, referenced by `package.json`
`types`). Use a `module`/`moduleResolution` setting that understands the `exports`
map (e.g. `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`):

```ts
import { createClient, K2Configuration } from '@keykosh/sdk';

const k2 = createClient({ baseUrl: process.env.K2_BASE_URL!, token: process.env.K2_TOKEN! });
const cfg: K2Configuration = await k2.getConfiguration('prod');
```

---

## 10. Docker / environment-variable usage

Because `createClient()` reads `K2_BASE_URL` / `K2_TOKEN` / `K2_ENV` (and the cache
reads `K2_CACHE_DIR`), a containerized app needs no code changes to point at a
platform — just set the environment.

```js
// app.js — no hard-coded URL or token
import { createClient } from '@keykosh/sdk';
export const k2 = createClient(); // all from the environment
```

```dockerfile
# Dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "app.js"]
```

```bash
docker run --rm \
  -e K2_BASE_URL=https://k2.acme.com \
  -e K2_TOKEN="$K2_TOKEN" \
  -e K2_ENV=prod \
  -e K2_CACHE_DIR=/var/cache/k2 \
  -v k2cache:/var/cache/k2 \
  myapp:latest
```

Notes:

- **Never bake the token into the image** — inject `K2_TOKEN` at runtime (env, Docker
  secret, or your orchestrator's secret store).
- To make the offline cache survive container restarts, mount a **volume** at
  `K2_CACHE_DIR`. Without a persistent mount, the last-known-good snapshot is lost on
  each new container.
- On AWS, the platform is typically an **internal** host — ensure your container's
  network can reach `K2_BASE_URL` and that `K2_BASE_URL`'s host matches the platform's
  licensed public host (or you'll get `421`).

---

## 11. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `K2Error: K2 baseUrl is required …` at construction | No `baseUrl` and no `K2_BASE_URL`. | Pass `baseUrl` or set `K2_BASE_URL`. |
| `K2Error: K2 token is required …` at construction | No `token` and no `K2_TOKEN`. | Pass `token` or set `K2_TOKEN`. |
| `K2Error: No default environment configured …` | Called a no-arg read with no `env`/`K2_ENV`. | Set `env` or pass an environment argument. |
| `K2 token rejected (HTTP 401/403) …` | Bad/expired token, or token not scoped to that environment. | Re-mint the token in the admin UI; verify the environment scope. |
| `K2 config not found (HTTP 404) …` | Environment or property doesn't exist. | Check the environment name / property key. |
| `K2 rejected the request host (HTTP 421) …` | `baseUrl` host isn't the platform's licensed public host. | Use the licensed host; confirm the platform's `K2_PUBLIC_HOST`. |
| Request hangs then throws `statusCode -1` | Timeout (`requestTimeoutMs`), DNS/connection failure, or unreachable platform. | Check network/DNS; raise `requestTimeoutMs`; rely on the offline cache if enabled. |
| Offline snapshot never used | `offlineCache` not enabled, no prior successful fetch, or the error wasn't an availability error. | Enable `offlineCache`; ensure at least one successful fetch happened; only transport/5xx failures fall back. |
| `stderr`: `offline snapshot … failed integrity check … (tampered or wrong token)` | The token changed since the snapshot was written, or the file was modified. | Expected after token rotation — a fresh successful fetch rewrites it. |
| `stderr`: `offline snapshot … is past its TTL; refusing (stale)` | Snapshot older than `ttlMillis`. | Expected; a fresh fetch rewrites it. Raise `ttlMillis` if you need a longer window. |
| `stderr`: `offline cache write failed …` | Cache dir not writable (read-only FS, permissions). | Point `K2_CACHE_DIR`/`cacheDir` at a writable path; mount a writable volume in Docker. |
| Offline cache never written despite `offlineCache: true` | An older platform build sent `offlineCacheAllowed: false`. | Every tier allows the cache on current platform versions; update the platform. |
| `require('@keykosh/sdk')` throws `ERR_REQUIRE_ESM` | The package is ESM-only. | Use `await import('@keykosh/sdk')` or convert your project to ESM. |

### Verifying at rest

The snapshot file (`config-<env>.json.enc`) starts with the ASCII bytes `K2C1` and
contains no plaintext — you can confirm your secrets aren't readable on disk:

```bash
head -c 4 ~/.k2/cache/config-prod.json.enc   # -> K2C1
strings ~/.k2/cache/config-prod.json.enc | grep -i secret   # -> (no matches)
```
