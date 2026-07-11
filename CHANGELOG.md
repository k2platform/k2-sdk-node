# Changelog

All notable changes to `@keykosh/sdk` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

_Nothing yet._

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

[Unreleased]: https://github.com/k2platform/k2-sdk-node/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/k2platform/k2-sdk-node/releases/tag/v1.0.0
