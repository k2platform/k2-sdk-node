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
8. [Offline behavior and the local config file](#8-offline-behavior-and-the-local-config-file)
9. [Hot reload](#9-hot-reload)
10. [CommonJS vs ESM](#10-commonjs-vs-esm)
11. [Docker / environment-variable usage](#11-docker--environment-variable-usage)
12. [Troubleshooting](#12-troubleshooting)
13. [Cross-language differences](#13-cross-language-differences)

---

## 0. The two ways to run

Almost everything in this manual follows from which of these you are, so start here.

| | **Production** — app + SDK in a container | **Development** — your laptop |
|---|---|---|
| Setting | `K2_OFFLINE=false` (the default) | `K2_OFFLINE=true` |
| Source of truth | the platform | `k2config-<env>.json` |
| Who edits config | the K2 admin UI, only | you, in the file |
| Who writes the file | the **SDK**, on every successful fetch | **you** |
| Network | fetches; falls back to the file when the platform is unreachable | none, ever |

> **`K2_OFFLINE=false` does not mean "no offline support".** It is the setting that *gives*
> you the offline fallback: the SDK keeps a local file current so a K2 outage cannot stop your
> app from booting. `K2_OFFLINE=true` means "never contact the server" — a different thing.

A third combination exists for short-lived jobs that must leave nothing on disk:
`K2_OFFLINE=false` with `K2_OFFLINE_CACHE=false` — the platform is the only source and no file
is written. (`K2_OFFLINE=true` with `K2_OFFLINE_CACHE=false` is contradictory and raises
`K2_INVALID_MODE` at construction.)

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
});

// Full configuration for the default environment. This also writes the local
// k2config-prod.json that will be served if the platform is later unreachable.
const cfg = await k2.getConfiguration();
const dbUrl = cfg.getString('db.url', 'jdbc:postgresql://localhost/app');
const debug = cfg.getBoolean('feature.debug', false);
const poolMax = cfg.getNumber('pool.size', 10);

// A single property (explicit environment).
const region = await k2.getProperty('prod', 'aws.region');

// Live updates — fires whenever an admin changes this environment's config.
const unsubscribe = k2.watch('prod', (fresh) => applyConfig(fresh));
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
});
```

`new K2Client` does **not** read environment variables — pass everything explicitly.
The constructor validates that `baseUrl` and `token` are present (throwing `K2Error` with
`K2_MISSING_BASE_URL` / `K2_MISSING_TOKEN`) and strips any trailing slash from `baseUrl`.
Misconfiguration fails here, at construction — not an hour later on the first read.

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

On success the resolved config is written to `k2config-<env>.json` (unless
`offlineCache: false`). On an **availability** failure — transport error, timeout or 5xx —
that file is served instead of throwing. Auth failures never are. With `offline: true` the
server is not contacted at all and the file is read directly. See
[section 8](#8-offline-behavior-and-the-local-config-file).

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
| `tokenFile` | `string` | `undefined` | Path to a file holding the token (Docker/Kubernetes secret mount). Used only when `token` is blank. Falls back to `K2_TOKEN_FILE` via `createClient`. See [credential resolution](#credential-resolution). |
| `env` | `string` | `undefined` | Default environment used by the no-arg `getConfiguration` / `getCachedConfiguration`. Falls back to `K2_ENV` via `createClient`. If unset, no-arg reads throw. |
| `requestTimeoutMs` | `number` | `10000` | Per-request timeout in milliseconds. On timeout the request is aborted and surfaces as an availability `K2Error` (`statusCode -1`). |
| `cacheTtlMs` | `number` | `300000` | In-memory TTL used by `getCachedConfiguration`, and the `watch()` polling interval when the change stream is unavailable. `0` disables the TTL cache. |
| `app` | `string` | `undefined` | App slug. Optional — the SDK doesn't need it to *find* the local file, only to *validate* it. Set it anyway (see §8). |
| `org` | `string` | `undefined` | Org slug; stamped into the file's `_k2.org`. |
| `offline` | `boolean` | `false` | `true` ⇒ never contact the server; the local file is the source of truth. |
| `offlineCache` | `boolean` | `true` | Keep a local `k2config-<env>.json` at all. `false` ⇒ nothing is written to disk. |
| `hotReload` | `boolean` | `true` when online | Whether `watch()` subscribes to the change stream. `false` ⇒ it polls instead. |
| `configDir` | `string` | `~/.k2/config` | Directory holding `k2config-<env>.json`. |
| `configFile` | `string` | `undefined` | One exact path — wins over every other candidate. |
| `offlineMaxAge` | `string \| number` | `undefined` | e.g. `'7d'`. Hard-refuse a file older than this. Unset ⇒ no limit. |
| `sts` | `boolean` | `false` | Authenticate with an AWS STS workload identity instead of a token. Org-scoped, so `app` is required. |
| `logger` | `(line: string) => void` | writes to `stderr` | Where the SDK's INFO/WARN lines go. |

### Environment variables

All are read by `createClient` (explicit options win).

| Var | Meaning |
|---|---|
| `K2_BASE_URL` | Platform URL, e.g. `https://k2.acme.com`. |
| `K2_TOKEN` | SDK token (the one secret — never commit it). |
| `K2_TOKEN_FILE` | Path to a file holding the token — the Docker/Kubernetes secret-mount shape. **Since 1.2.0.** |
| `K2_TOKEN_ENC` | KMS-encrypted token ciphertext, decrypted at first use. |
| `K2_ENV` | Default environment for the no-arg reads. |
| `K2_ORG` / `K2_APP` | Org and app slugs. |
| `K2_OFFLINE` | `true` ⇒ never contact the server. Default `false`. |
| `K2_OFFLINE_CACHE` | `false` ⇒ keep nothing on disk. Default `true`. |
| `K2_HOT_RELOAD` | `false` ⇒ `watch()` polls instead of subscribing. |
| `K2_CONFIG_DIR` | Directory holding `k2config-<env>.json`. Default `~/.k2/config`. |
| `K2_CONFIG_FILE` | One exact path — wins over everything else. |
| `K2_OFFLINE_MAX_AGE` | e.g. `7d`. Hard-refuse an older file. Default: no limit. |
| `K2_CACHE_TTL` | In-memory TTL / `watch()` poll interval. |
| `K2_STS_ENABLED` | `true` ⇒ authenticate with an AWS STS workload identity. |

**Deprecated, honored for one minor release** (each logs a WARN on use):

| Old | New | Mapping |
|---|---|---|
| `K2_SOURCE` | `K2_OFFLINE` | `file`→`true`, `server`→`false`, `auto`→`true` iff a file exists for the env |
| `K2_CACHE_DIR` | `K2_CONFIG_DIR` | direct |

### Credential resolution

The first of these that is set wins:

1. `token` passed to `createClient` / `new K2Client`;
2. `K2_TOKEN`;
3. `K2_TOKEN_FILE` — **since 1.2.0**;
4. `K2_TOKEN_ENC`.

(`sts` / `K2_STS_ENABLED` is a different mechanism — an AWS workload identity instead of a static
token — and is not part of this chain.)

`K2_TOKEN_FILE` exists for mounted secrets: Docker `secrets:`, a Kubernetes `Secret` mounted as a
volume, or a Vault agent template. The file's contents are **trimmed** of leading and trailing
whitespace, so the trailing newline such a mount almost always carries is harmless. It is read
**once**, when the client resolves its token — not per request — so rotating the file needs a
restart or a fresh client.

A path that is **missing, unreadable, or empty after trimming** raises `K2_TOKEN_FILE_UNREADABLE`
naming the path. It never falls through silently to "no token": that would surface as
`K2_MISSING_TOKEN` and point you at `K2_TOKEN`, which was never the problem.

> On `@keykosh/sdk` **1.1.x and earlier the variable is ignored entirely**, so an app relying on it
> fails at construction with `K2_MISSING_TOKEN`. The Java and Python SDKs honour it from
> `k2-sdk-java` 1.1.1 and `keykosh-sdk` 1.2.0 respectively.

---

## 7. Error handling

All failures throw **`K2Error`** (exported from the package):

```js
import { K2Error, K2ErrorCode } from '@keykosh/sdk';

try {
  const cfg = await k2.getConfiguration('prod');
} catch (err) {
  if (err instanceof K2Error) {
    console.error(`K2 ${err.code}: ${err.message}`);
    if (err.code === K2ErrorCode.MISSING_TOKEN) { /* … */ }
    if (err.isAvailabilityError()) {
      // transient — platform unreachable or 5xx; safe to retry / degrade
    } else {
      // config / file / auth — a real problem to fix
    }
    if (err.cause) console.error('caused by:', err.cause);
  }
}
```

### `K2Error` shape

| Member | Type | Meaning |
|---|---|---|
| `code` | `string` | A stable `K2ErrorCode` — greppable, and unchanged when messages are reworded. **Branch on this, not on the message.** |
| `message` | `string` | What was attempted, what happened, and what to do about it. |
| `statusCode` | `number` | HTTP status from the platform, or `-1` for a transport/configuration/file error. |
| `cause` | `unknown` (optional) | The underlying error (e.g. the network error, or a JSON parse error). |
| `isAvailabilityError()` | `boolean` | `true` only for `K2_UNREACHABLE`, `K2_TIMEOUT` and `K2_SERVER_ERROR` — the codes eligible for the local file. |

### The codes

**Config** — a misconfiguration. Raised when the client is **constructed**, so a bad
deployment fails immediately rather than an hour later on the first read.

| Code | Meaning |
|---|---|
| `K2_MISSING_BASE_URL` | no `baseUrl` and no `K2_BASE_URL` (and not `offline`) |
| `K2_MISSING_TOKEN` | no `token`, `tokenFile`, `tokenEnc` or `sts` credential |
| `K2_TOKEN_FILE_UNREADABLE` | `tokenFile` / `K2_TOKEN_FILE` names a file that is missing, unreadable, or empty once trimmed. Never downgraded to `K2_MISSING_TOKEN` — the operator named a file, so the file is what the error reports |
| `K2_INVALID_MODE` | `offline: true` with `offlineCache: false` — contradictory |
| `K2_MISSING_ENV` | no environment passed and no `K2_ENV`. **Raised on read, not construction** — one client can legitimately serve several environments via `getConfiguration(env)`, so requiring a default up front would break that API. |

**File** — something about the local `k2config-<env>.json`. None of these fall back to the
server: a broken or foreign file is a bug to fix, not an outage to route around.

| Code | Meaning |
|---|---|
| `K2_FILE_NOT_FOUND` | `offline: true` and no file exists; the message lists every path searched |
| `K2_FILE_MALFORMED` | not valid JSON, or no `properties` object |
| `K2_FILE_APP_MISMATCH` | the file's `_k2.app` is a different app — see §8 |
| `K2_FILE_STALE` | older than `offlineMaxAge` |
| `K2_FILE_UNMANAGED` | `_k2.managed` is not `true`, so you own the file and the SDK refused to overwrite it |
| `K2_FILE_NOT_WRITABLE` | the directory isn't writable. Logged **once** at WARN and suppressed — never thrown |

**Auth** — the platform is reachable and refusing. A valid file on disk is deliberately
**declined**, because an auth failure is not an outage; the message says so.

| Code | `statusCode` | Meaning |
|---|---|---|
| `K2_UNAUTHORIZED` | 401 | token rejected — bad or expired |
| `K2_FORBIDDEN` | 403 | token has no access to that environment |
| `K2_NOT_FOUND` | 404 | no config for that environment/key |
| `K2_HOST_NOT_LICENSED` | 421 | `baseUrl` host doesn't match the platform's licensed host (`K2_PUBLIC_HOST`) |

**Other** — reachable and refusing, for a reason none of the above names.

| Code | `statusCode` | Meaning |
|---|---|---|
| `K2_REQUEST_FAILED` | an unexpected non-2xx (a 400 or 429, say) | the residual bucket. Like the auth codes it never serves the local file; **unlike** them it says nothing about your credential, so don't treat it as a token problem |

**Availability** — the platform could not be reached. These, and only these, serve the local
file when one is present.

| Code | `statusCode` | Meaning |
|---|---|---|
| `K2_UNREACHABLE` | `-1` | DNS failure, connection refused, bad `baseUrl` |
| `K2_TIMEOUT` | `-1` | exceeded `requestTimeoutMs` |
| `K2_SERVER_ERROR` | 5xx | platform-side failure, or an unparseable response |

If the platform is unreachable **and** a file exists but cannot be used, you get the *file's*
code (`K2_FILE_APP_MISMATCH`, `K2_FILE_STALE`, …) with the outage noted in the message — the
specific diagnosis, not a generic "unreachable".

---

## 8. Offline behavior and the local config file

One plaintext file per environment, serving both personas from §0:

```json
{
  "_k2": {
    "org": "acme",
    "app": "billing",
    "env": "prod",
    "managed": true,
    "fetchedAt": "2026-08-03T18:04:11Z",
    "sdk": "node/1.2.0"
  },
  "properties": {
    "db.url": "jdbc:postgresql://localhost:5432/billing",
    "db.pool": 20,
    "feature.x": true
  }
}
```

`properties` is nested under its own key so a config key literally named `_k2` can't collide
with the header. Files are written mode `0600` in a `0700` directory, via temp-file + rename,
so a concurrent reader sees the old file or the new one — never a partial one.

### Where it lives

First hit wins:

```
$K2_CONFIG_FILE                     exact path — and nothing else is consulted
./k2config-<env>.json               repo-local — the dev case
$K2_CONFIG_DIR/k2config-<env>.json  or, when unset, ~/.k2/config/k2config-<env>.json
```

**Naming an explicit location is exclusive of the machine default — not of the working
directory.** `K2_CONFIG_FILE` means *that* file and nothing else. `K2_CONFIG_DIR` **replaces**
`~/.k2/config` rather than preceding it, so a stale file in a home directory can never quietly
satisfy a read that should have failed loudly — but it does **not** suppress
`./k2config-<env>.json`, which is always searched first. Only `K2_CONFIG_FILE` does that. The
repo-local candidate is kept deliberately: a repo is per-app, so it can't hold a foreign app's
file. If your process's working directory might contain a `k2config-<env>.json` you don't want
used, point `K2_CONFIG_FILE` at the exact file rather than setting a directory.

All three K2 SDKs order these candidates identically.

The SDK never *creates* a repo-local file — that is your deliberate `cp` (see below).

### Why the app name is inside the file, not in its name

- **`K2_APP` stays optional** — the SDK doesn't need it to *locate* the file, only to
  *validate* it.
- **One predictable string** to document and gitignore: `k2config-*.json`.
- **A collision becomes detectable.** Two apps sharing a config directory both write
  `k2config-prod.json`; the second overwrites the first. The loser then reads a file whose
  `_k2.app` doesn't match and fails with `K2_FILE_APP_MISMATCH` **naming both apps and the
  fix**, instead of silently serving the wrong app's config.

> The collision is *diagnosable*, not *eliminated* — the filename still has no app segment.
> The fix is one `K2_CONFIG_DIR` per app, or a repo-local file per repo.

**Set `K2_APP` even though it is optional.** With `K2_OFFLINE=true` and no `K2_APP` the SDK
has nothing to validate against — it never contacts the server, so it cannot know which app it
*should* be, and will trust whatever the file says. Setting `K2_APP` turns that into a checked
invariant from the very first cold read. (When online, the SDK remembers the app the server
resolved and validates against that.)

### Secrets

**The file is plaintext, and on the token read path it holds secret values in clear.** This is
deliberate: production's file is machine-written and never opened, and a developer's holds test
values. It also means an AWS STS workload identity — which has no static token — can keep an
offline file, which the old token-derived encryption made impossible.

> **Add `k2config-*.json` to your `.gitignore`.** Commit one only when it holds no real
> secrets.

### Staleness

There is **no hard TTL by default**. Refusing to boot during an outage is a worse failure than
booting slightly stale config, especially now that hot reload keeps the file current. Every
file-served read logs a WARN carrying the file's age. If you want a hard limit, set
`K2_OFFLINE_MAX_AGE` (e.g. `7d`) and an older file is refused with `K2_FILE_STALE`.

### Read-only filesystems

`readOnlyRootFilesystem: true` is common in hardened Docker and Kubernetes, and `~/.k2/config`
will not be writable there. A failed write is logged **once** at WARN as `K2_FILE_NOT_WRITABLE`
— naming the path and suggesting a mounted volume or `K2_OFFLINE_CACHE=false` — and then
suppressed. It is never retried per-fetch and never thrown. The app runs normally with no
offline fallback, which is exactly what the operator chose.

### Taking ownership of a file (the dev workflow)

No CLI is involved: the SDK is the generator.

```bash
# 1. Run once online — the SDK writes the file as a side effect of the first fetch.
K2_BASE_URL=https://k2.acme.com K2_TOKEN=… K2_ENV=dev node app.js

# 2. Move it into the repo (repo-local wins the resolution order).
cp ~/.k2/config/k2config-dev.json ./k2config-dev.json
#    then edit "_k2": { "managed": false } and change values freely

# 3. From now on, no server.
K2_OFFLINE=true node app.js
```

`_k2.managed` is the ownership guard. It is present only on SDK-written files; set it to
`false` and the SDK **refuses to write** that file, raising `K2_FILE_UNMANAGED` instead. That
is what makes "my hand-edits vanished" impossible.

### Using `K2ConfigStore` directly

The file store is exported if you need to inspect or pre-seed a file yourself:

```js
import { K2ConfigStore } from '@keykosh/sdk';

const store = new K2ConfigStore({ dir: '/etc/myapp' });
store.candidates('prod');   // every path that would be searched, in order
store.resolve('prod');      // the one that exists, or undefined
const hit = store.load('prod', { app: 'billing' });  // throws K2_FILE_* on a bad file
store.save('prod', { 'db.url': '…' }, { app: 'billing' });
```

---

## 9. Hot reload

`watch(environment?, handler)` calls `handler(config)` whenever the platform reports a change
to that environment, and returns an `unsubscribe()` function.

```js
const k2 = createClient({ baseUrl: 'https://k2.acme.com', token: process.env.K2_TOKEN });

const unsubscribe = k2.watch('prod', (cfg) => {
  pool.resize(cfg.getNumber('pool.size', 10));
  flags.replace(cfg.toObject());
});

process.on('SIGTERM', unsubscribe);
```

**Transport is Server-Sent Events** over plain `fetch` — no new dependency, and it survives
ALBs and proxies that would block a WebSocket. The stream carries a **signal, not values**: on
`config.changed` the SDK re-fetches `/current`. That keeps secrets off a long-lived connection,
exercises the authorization path on every update, and means a client that missed events while
disconnected self-heals on reconnect with a full fetch.

Each push also **rewrites the local config file**, so the snapshot you would fall back to
during an outage is the one hot reload last delivered.

**It degrades rather than fails.** A dropped connection reconnects with backoff. If the stream
is unavailable entirely — an older platform that has no `/stream` endpoint, or a proxy that
strips SSE — `watch()` logs that once and **falls back to polling** on `cacheTtlMs`. Your app
still gets updates; they just arrive on the poll interval. Set `hotReload: false` to choose
polling outright.

With `offline: true` no stream is opened at all: there is no server to subscribe to.

> **Server requirement:** the change stream needs a platform built on or after 2026-08-03.
> Against an older one the endpoint 404s and the SDK polls — no error, no upgrade required.

---

## 10. CommonJS vs ESM

`@keykosh/sdk` is **ESM-only** (`"type": "module"`), matching Node 18+ norms.

### ESM (native)

```js
import { createClient, K2Client, K2Configuration, K2ConfigStore, K2Error, K2ErrorCode } from '@keykosh/sdk';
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

## 11. Docker / environment-variable usage

Because `createClient()` reads its whole configuration from the environment, a containerized
app needs no code changes to point at a platform — just set the variables.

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
  -e K2_APP=billing \
  -e K2_CONFIG_DIR=/var/lib/k2 \
  -v k2config:/var/lib/k2 \
  myapp:latest
```

To keep the token out of the process environment entirely, mount it as a file and name the path
instead (**1.2.0+**):

```yaml
# docker-compose.yml
services:
  my-app:
    image: myapp:latest
    environment:
      K2_BASE_URL: "https://k2.acme.com"
      K2_ENV: "prod"
      K2_TOKEN_FILE: "/run/secrets/k2_token"
    secrets: [k2_token]
secrets:
  k2_token:
    file: ./k2.token        # never commit this file
```

Notes:

- **Never bake the token into the image** — inject `K2_TOKEN` at runtime (env, Docker
  secret, or your orchestrator's secret store), or mount it and set `K2_TOKEN_FILE`.
- To make the offline file survive container restarts, mount a **volume** at
  `K2_CONFIG_DIR`. Without a persistent mount, each new container starts with no
  last-known-good config and a platform outage at boot has nothing to fall back to.
- **One `K2_CONFIG_DIR` per app.** If two apps share a mounted volume they will overwrite
  each other's `k2config-<env>.json`; with `K2_APP` set, the loser fails loudly with
  `K2_FILE_APP_MISMATCH` rather than serving the wrong config.
- If the container runs with a **read-only root filesystem**, either mount a writable volume
  at `K2_CONFIG_DIR` or set `K2_OFFLINE_CACHE=false` to opt out and silence the warning.
- On AWS, the platform is typically an **internal** host — ensure your container's
  network can reach `K2_BASE_URL` and that `K2_BASE_URL`'s host matches the platform's
  licensed public host (or you'll get `421` / `K2_HOST_NOT_LICENSED`).

---

## 12. Troubleshooting

Every row is keyed by the error `code`, which is stable — match on that rather than on message
text.

| Code / symptom | Likely cause | Fix |
|---|---|---|
| `K2_MISSING_BASE_URL` at construction | No `baseUrl` and no `K2_BASE_URL`. | Pass `baseUrl` or set `K2_BASE_URL`. (Not needed with `offline: true`.) |
| `K2_MISSING_TOKEN` at construction | No `token`, `tokenFile`, `tokenEnc` or `sts`. | Pass `token` or set `K2_TOKEN`. If `K2_TOKEN_FILE` *is* set, check the SDK version — 1.1.x ignores it. |
| `K2_TOKEN_FILE_UNREADABLE` at construction | The path doesn't exist (Secret not mounted, or mounted elsewhere), the process can't read it (permissions / `runAsUser`), or it is blank. | The error names the path — check the mount, the file mode, and that the Secret key isn't empty. |
| `K2_INVALID_MODE` at construction | `offline: true` with `offlineCache: false`. | Contradictory — offline mode *needs* a file. Drop one of the two. |
| `K2_MISSING_ENV` on a read | No-arg read with no `env`/`K2_ENV`. | Set `env`, or pass the environment to the call. |
| `K2_UNAUTHORIZED` / `K2_FORBIDDEN` | Bad or expired token, or the token isn't scoped to that environment. | Re-mint the token in the admin UI → Tokens; check the environment scope. |
| `K2_NOT_FOUND` | The environment or property doesn't exist. | Check the environment name / property key. |
| `K2_HOST_NOT_LICENSED` | `baseUrl`'s host isn't the platform's licensed public host. | Use the licensed host; confirm the platform's `K2_PUBLIC_HOST`. |
| `K2_TIMEOUT` / `K2_UNREACHABLE` | DNS or connection failure, or slower than `requestTimeoutMs`. | Check network/DNS; raise `requestTimeoutMs`. With a local file present these do not throw at all. |
| The local file was never used during an outage | No prior successful fetch, `offlineCache: false`, or the failure wasn't an availability error. | Confirm one successful fetch wrote the file; remember auth failures deliberately never fall back. |
| `K2_FILE_NOT_FOUND` with `offline: true` | No file at any candidate path — the message lists them all. | Run once with `K2_OFFLINE=false` to have the SDK write it (§8). |
| `K2_FILE_APP_MISMATCH` | Two apps sharing one config directory; the other wrote last. | Give each app its own `K2_CONFIG_DIR`, or keep the file in each repo. |
| `K2_FILE_UNMANAGED` on write | The file's `_k2.managed` is not `true`, so you own it. | Intended — it protects your hand-edits. Set `K2_OFFLINE=true` to read-only it, or set `managed` back to `true` to hand it back to the SDK. |
| `K2_FILE_STALE` | Older than `K2_OFFLINE_MAX_AGE`. | Refresh it with one online run, or raise/unset the limit. |
| `K2_FILE_NOT_WRITABLE` in the log (once) | Read-only filesystem or wrong permissions. | Mount a writable volume at `K2_CONFIG_DIR`, or set `K2_OFFLINE_CACHE=false` to opt out. |
| `hot reload … falling back to polling` in the log | The platform predates the change stream, or a proxy strips SSE. | Harmless — updates arrive on `cacheTtlMs` instead. Upgrade the platform, or allow `text/event-stream` through the proxy. |
| `require('@keykosh/sdk')` throws `ERR_REQUIRE_ESM` | The package is ESM-only. | Use `await import('@keykosh/sdk')` or convert your project to ESM. |

### Inspecting the file

It is plain JSON — read it directly:

```bash
cat ~/.k2/config/k2config-prod.json | jq '._k2'   # which app/env/when, and managed
```

Remember it holds secret values in clear on the token read path: keep it gitignored
(`k2config-*.json`) and treat it like any other credential-bearing file.

---

## 13. Cross-language differences

The three K2 SDKs — `@keykosh/sdk` (Node), `keykosh-sdk` (Python) and
`com.k2platform:k2-sdk-java` — share one contract: the same environment variables, the same
credential precedence, the same error **codes**, the same local file format and resolution order,
and the same read endpoints. Env-var bootstrap is shared too: `createClient()` here,
`create_client()` in Python, and `K2Client.fromEnv()` in Java (since 1.1.1) read the same variable
set. Five differences are deliberate and are not going to be reconciled, so check these before
copying a snippet between languages.

| | Node | Python | Java |
|---|---|---|---|
| Exception type | `K2Error` | `K2Error` | **`K2Exception`** |
| Error-code classes | prose (§7) | prose | `K2ErrorCode.Kind` enum |
| `snapshot(env)` — raw property map | — | — | ✅ |
| `getOfflineCacheAllowed()` | — | — | ✅ |
| Deprecated `K2_SOURCE` / `K2_CACHE_DIR` aliases | honoured (WARN) | honoured (WARN) | **not honoured** by `fromEnv()` |
| Runtime dependencies | none | none | Jackson |

- **Catch `K2Error` here, `K2Exception` on Java.** Renaming either would be a breaking change for
  a cosmetic gain, so any cross-language instruction to "catch `K2Error`" is wrong in one of the
  three. The `code` values are identical, so a runbook keyed on codes travels unchanged.
- **There is no `Kind` enum in this SDK.** Java exposes `K2ErrorCode.kind()`
  (`CONFIG`/`FILE`/`AUTH`/`AVAILABILITY`/`OTHER`); here the same four-plus-one grouping is
  documented in §7 and the only programmatic split is `isAvailabilityError()` — the one that
  decides whether the local file may be served. Branch on the code otherwise.
- **`snapshot(env)` and `getOfflineCacheAllowed()` are Java-only.** `snapshot` returns the raw
  property map that Java's Spring `PropertySource` layers in; use `cfg.toObject()` for the
  equivalent here. `getOfflineCacheAllowed()` reads a **vestigial** server response field (always
  `true`; no SDK acts on it, and the offline file is available on every licence tier) — this
  SDK's `K2Configuration` has no such property.
- **This SDK honours the deprecated `K2_SOURCE` / `K2_CACHE_DIR` aliases; Java's `fromEnv()` does
  not.** They still work here (with a WARN) for one more minor release. A container spec that
  relies on them will not configure the Java SDK — move to `K2_OFFLINE` and `K2_CONFIG_DIR`, which
  all three read.
- **"Zero-dependency" describes this SDK and the Python one.** Java's core needs Jackson, so don't
  carry the phrase across.
