# Changelog

All notable changes to `@keykosh/sdk` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.0] - 2026-12-26

### Security

- **Redirects no longer carry the token to another host.** Earlier releases followed any redirect
  and re-sent `X-API-Token` to wherever it pointed. Redirects are now followed only to
  the same scheme, host and port, or from http to https on the same host. Any other redirect fails
  with `K2_REQUEST_FAILED`. If your base URL redirects to a different host, set `baseUrl` to the
  final address before upgrading.

### Added

- **Hot reload over an AWS STS workload identity.** `watch()` now subscribes to
  `POST /api/config/sts/{app}/{env}/stream` when the client authenticates with an STS identity.
  Previously it addressed the token-only stream path with no token, so every STS client logged
  `change stream unavailable (HTTP 401)` and silently degraded to polling at the cache TTL —
  5 minutes by default. Against a platform that predates the endpoint the SDK still degrades to
  polling, exactly as before.

### Changed

- The stream connect request is built **per connection attempt** rather than once, so every
  reconnect carries a newly signed `sts:GetCallerIdentity` envelope. A SigV4 signature is only
  minutes-fresh; reusing one would make reconnects fail after a few minutes of downtime.
- `hotReload: true` combined with `offline: true` now warns at construction instead of being
  silently ignored until `watch()` is called. Offline still wins — there is no server to subscribe
  to — and it stays a warning rather than an error because nothing is lost.

## [1.2.0] - 2026-08-12

Cross-SDK parity: `K2_TOKEN_FILE` now works in all three K2 SDKs with identical semantics.
Purely additive — a variable the SDK previously ignored. Degraded-path logs also now name the
underlying transport failure instead of the error code alone.

### Added

- **`K2Error.outageDetail`** — a short `CODE: reason` string for logs, naming the underlying
  transport failure when there was one, and falling back to the bare code when there is none
  (a 5xx, say). The degraded paths — serving the local file, or reporting that the file was
  unusable — previously logged the code alone, and `K2_UNREACHABLE` covers a DNS failure, a
  refused connection and a TLS verification failure alike. An expired certificate or an internal
  CA missing from `NODE_EXTRA_CA_CERTS` therefore read as "unreachable", with nothing to tell a
  misconfiguration apart from a genuine outage.
- **`causeDetail(err)`**, exported — the helper behind it. `fetch` reports every transport failure
  as the same `TypeError: fetch failed` and puts the real reason on `.cause`; this unwraps to the
  innermost message and prefixes the OpenSSL/libuv code (`CERT_HAS_EXPIRED`, `ENOTFOUND`, …) when
  one is present.

- **`K2_TOKEN_FILE` / `tokenFile`** — read the SDK token from a file instead of an environment
  variable, the `*_FILE` convention used by Docker secrets and Kubernetes secret mounts. The
  file is read **once at construction** and stripped of surrounding whitespace, since a mounted
  secret almost always ends in a newline. Credential precedence is
  `token:` → `K2_TOKEN` → `K2_TOKEN_FILE` → `K2_TOKEN_ENC`.
  This was previously documented as a language-neutral container pattern but implemented only
  in the Java SDK's Spring integration; a Node deployment following that guidance got a hard
  `K2_MISSING_TOKEN` at boot.
- **`K2_TOKEN_FILE_UNREADABLE`** error code. A named file that is missing, unreadable, or empty
  once stripped raises it at construction, naming the path — never a silent fallthrough to
  "no token". The operator named a file; if it does not hold a token, that is the failure worth
  reporting, not the generic missing-token message it would otherwise become.

### Changed

- The `K2_MISSING_TOKEN` message now lists `K2_TOKEN_FILE` alongside `K2_TOKEN` and
  `K2_TOKEN_ENC`.

## [1.1.0] - 2026-08-03

Offline modes and hot reload, per `OFFLINE_AND_HOTRELOAD_DESIGN.md`. No server upgrade is
required: against an older platform the change stream 404s and `watch()` polls instead.

### Added

- **Hot reload** — `watch(env, handler)` subscribes to the platform's change stream over
  Server-Sent Events and fires when an admin edits config, with no polling. Reconnects with
  backoff, degrades to polling on `cacheTtlMs` when a proxy strips SSE, and refreshes the
  local file on every push. Returns an unsubscribe function.
- **Stable error codes** — every `K2Error` now carries a greppable `code` (`K2_UNREACHABLE`,
  `K2_FILE_APP_MISMATCH`, …) alongside `statusCode`. `isAvailabilityError()` is now a
  function of the code.
- `K2_OFFLINE` / `K2_OFFLINE_CACHE` / `K2_HOT_RELOAD` / `K2_OFFLINE_MAX_AGE` environment
  wiring, and `K2ConfigStore` as the public local-file API.

### Changed

- **The offline cache is now a plaintext, self-describing `k2config-<env>.json`** replacing
  the encrypted binary `K2C1` blob. It records its own org/app/env, so two apps sharing a
  directory fail with `K2_FILE_APP_MISMATCH` naming both instead of silently serving each
  other's config, and it can be read and hand-edited. `_k2.managed: false` takes ownership of
  a file and the SDK will never overwrite it.
  **The file holds secret values in clear — gitignore `k2config-*.json`.**
- The token-derived encryption keys are gone, so an STS workload identity (which has no
  static token) can keep an offline file for the first time.
- No hard TTL by default. K2C1's 24h expiry existed to bound how long secrets stayed usable on
  disk; with hot reload keeping the file current, refusing to boot during an outage is the
  worse failure. Set `K2_OFFLINE_MAX_AGE` to reinstate a limit.
- A read-only filesystem no longer breaks the app: a failed write is logged once as
  `K2_FILE_NOT_WRITABLE` and suppressed, never thrown.

### Fixed

- During an outage, a local file that exists but **cannot be used** now raises its own
  diagnosis (`K2_FILE_APP_MISMATCH`, `K2_FILE_STALE`, `K2_FILE_MALFORMED`) instead of being
  downgraded to a WARN and reported as the generic — and untrue — "no offline file exists".

### Deprecated

- `K2_SOURCE` (use `K2_OFFLINE`) and `K2_CACHE_DIR` (use `K2_CONFIG_DIR`). Both still work for
  one minor release and log a warning.

### Removed

- `OfflineConfigCache`, `K2ConfigFileSource`, and the `K2C1` binary format. Legacy
  `~/.k2/cache/config-<env>.json.enc` files are unlinked on the first successful write.

## [1.0.0] - 2026-07-03

### Added

- Initial release of the KeyKosh (K2) Node.js client SDK — a zero-dependency,
  ESM-only package for Node 18+.
- **Token-scoped configuration reads** against a self-hosted K2 platform:
  `GET /api/config/token/{env}/current` (full config) and
  `GET /api/config/token/{env}/properties/{key}` (single property), authenticated
  with `Authorization: Bearer <token>` and `X-API-Token`. `baseUrl` is required —
  no vendor default URL and no callback home.
- **`K2Client`** with `getConfiguration`, `getCachedConfiguration`, `getProperty`,
  and `getString`, plus a `createClient` factory that reads `K2_BASE_URL` /
  `K2_TOKEN` / `K2_ENV` from the environment.
- **`K2Configuration`** typed view with `has`, `getString`, `getNumber`,
  `getBoolean`, and `toObject` accessors (with fallbacks).
- **In-memory TTL cache** (`cacheTtlMs`) that serves the last value through a
  failed refresh.
- **Encrypted offline last-known-good cache** (`OfflineConfigCache`): on-disk
  snapshot that is AES-256-GCM encrypted, HMAC-SHA256 integrity-sealed, and
  TTL-bounded, with keys derived from the SDK token (rotating the token
  invalidates the snapshot). Binary `K2C1` format is byte-compatible with the
  Java and Python SDKs. Honors the server-driven `offlineCacheAllowed` flag
  (skips the write when a server sends `false`).
- **`K2Error`** with an HTTP `statusCode` (or `-1` for transport/config errors)
  and `isAvailabilityError()` to distinguish availability blips (transport / 5xx)
  from auth/not-found errors (401/403/404/421) that always surface.
- Hand-written TypeScript type definitions (`index.d.ts`).
- MIT license.

[Unreleased]: https://github.com/k2platform/k2-sdk-node/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/k2platform/k2-sdk-node/releases/tag/v1.3.0
[1.2.0]: https://github.com/k2platform/k2-sdk-node/releases/tag/v1.2.0
[1.1.0]: https://github.com/k2platform/k2-sdk-node/releases/tag/v1.1.0
[1.0.0]: https://github.com/k2platform/k2-sdk-node/releases/tag/v1.0.0
