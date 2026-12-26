import { readFileSync } from 'node:fs';
import { K2Error, K2ErrorCode, causeDetail } from './errors.js';
import { isRedirect, safeFetch } from './http.js';
import { K2Configuration } from './configuration.js';
import { K2ConfigStore, parseDuration, humanAge } from './configStore.js';
import { kmsDecrypt } from './kmsDecrypt.js';
import { awsStsSigner } from './stsSigner.js';
import { openConfigStream } from './stream.js';

const SDK_VERSION = 'node/1.3.0';
const DEFAULT_CACHE_TTL_MS = 300_000;

/**
 * Client for reading configuration from a self-hosted KeyKosh (K2) platform.
 *
 * Two personas, two booleans (OFFLINE_AND_HOTRELOAD_DESIGN.md §1):
 *
 * | | server | local file | who writes the file |
 * |---|---|---|---|
 * | `offline: false` **(default)** | source of truth | used only when the server is unreachable | the SDK |
 * | `offline: true` | never contacted | source of truth | you |
 * | `offline: false, offlineCache: false` | only source | none | nobody |
 *
 * `offline: false` does **not** mean "no offline support" — it still keeps a local
 * `k2config-<env>.json`, and that is the whole resilience story. It means "the server is
 * authoritative", which is what makes it safe for the SDK to overwrite the file.
 *
 * Auth: an SDK token (app- or org-scoped) via `Authorization: Bearer` / `X-API-Token`, a
 * KMS-envelope token (`tokenEnc`), or an AWS STS workload identity. The SDK talks to exactly
 * one host — your own platform.
 *
 * Endpoints:
 *   - app-scoped token : GET /api/config/token/{env}/current  · /stream
 *   - org-scoped token : GET /api/config/token/{app}/{env}/current · /stream  (app via `app`/K2_APP)
 */
export class K2Client {
  /**
   * @param {object} options
   * @param {string} [options.baseUrl]      platform URL (required unless offline)
   * @param {string} [options.token]        SDK token (or tokenFile / tokenEnc / sts / offline)
   * @param {string} [options.tokenFile]    file holding the token (K2_TOKEN_FILE), for secret mounts
   * @param {string} [options.tokenEnc]     KMS-encrypted token ciphertext (K2_TOKEN_ENC)
   * @param {(ct:string)=>Promise<string>} [options.tokenDecryptor] override for tokenEnc
   * @param {string} [options.org]          org slug — stamped into the file's `_k2.org`
   * @param {string} [options.app]          app slug — optional; when set, validated against `_k2.app`
   * @param {boolean} [options.offline=false]      true ⇒ never contact the server
   * @param {boolean} [options.offlineCache=true]  keep a local `k2config-<env>.json` at all
   * @param {boolean} [options.hotReload]   subscribe to the change stream in `watch()` (default: !offline)
   * @param {string} [options.configDir]    K2_CONFIG_DIR
   * @param {string} [options.configFile]   K2_CONFIG_FILE — one exact path
   * @param {number|string} [options.offlineMaxAge] hard-refuse a file older than this (e.g. '7d')
   * @param {boolean} [options.sts]         authenticate with an AWS STS workload identity
   * @param {()=>Promise<object>} [options.stsSigner] custom STS signer
   * @param {string} [options.env]          default environment for the no-arg reads
   * @param {number} [options.requestTimeoutMs=10000]
   * @param {number} [options.cacheTtlMs]   in-memory TTL for getCachedConfiguration; also the
   *                                        `watch()` polling interval when the stream is unavailable
   * @param {(line:string)=>void} [options.logger] where the INFO/WARN lines go (default stderr)
   */
  constructor(options = {}) {
    this.offline = options.offline === true;
    this.offlineCacheEnabled = options.offlineCache !== false;
    this.organization = options.org || undefined;
    this.application = options.app || undefined;
    this.defaultEnvironment = options.env || undefined;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10000;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.hotReload = options.hotReload ?? !this.offline;
    this._log = options.logger || ((line) => process.stderr.write(line + '\n'));

    // --- fail fast on configuration errors, at construction, not on first read ---
    if (this.offline && !this.offlineCacheEnabled) {
      throw new K2Error(
        K2ErrorCode.INVALID_MODE,
        'K2: offline=true with offlineCache=false is contradictory — offline mode reads the local '
        + 'file, and offlineCache=false says there is no local file.\n'
        + 'Set K2_OFFLINE=true (file is the source of truth) or K2_OFFLINE_CACHE=false (server '
        + 'only, nothing on disk), not both.');
    }
    // Offline + an explicit hotReload=true is impossible to honour rather than ambiguous — there
    // is no server to subscribe to, so offline wins. That makes it a WARN, not the INVALID_MODE
    // above: nothing is lost, and throwing would break the ordinary case of a fleet-wide
    // K2_HOT_RELOAD=true with one deployment flipped offline. Said here rather than inside
    // watch(), which an app that only reads config never calls.
    if (this.offline && options.hotReload === true) {
      this._warn('K2: K2_HOT_RELOAD=true is ignored in offline mode (K2_OFFLINE=true) — the local '
        + 'file is the only source, so there is no change stream to subscribe to.');
    }

    this.stsSigner = options.stsSigner || (options.sts ? awsStsSigner : undefined);
    this.baseUrl = options.baseUrl ? String(options.baseUrl).replace(/\/+$/, '') : undefined;
    this.token = options.token || undefined;

    // Credential precedence: explicit token → K2_TOKEN_FILE → K2_TOKEN_ENC. (K2_TOKEN is bound
    // onto `token` by createClient, so it shares the first rung.)
    //
    // The file is read even in offline mode: naming an unreadable file is a misconfiguration
    // worth reporting wherever it happens, and reading it costs one syscall. K2_TOKEN_ENC is
    // different — decrypting it is a KMS round trip, so it stays lazy and offline mode, which is
    // fully local, never reaches it.
    if (!this.token && options.tokenFile) {
      this.token = readTokenFile(options.tokenFile);
    }

    this._tokenEnc = options.tokenEnc || undefined;
    this._tokenDecryptor = options.tokenDecryptor || kmsDecrypt;
    this._tokenPromise = undefined;

    if (!this.offline) {
      if (!this.baseUrl) {
        throw new K2Error(
          K2ErrorCode.MISSING_BASE_URL,
          'K2: no platform URL configured. Set K2_BASE_URL, or pass baseUrl:, to your own '
          + 'platform (e.g. http://localhost:8080 or https://k2.acme.com).\n'
          + 'The SDK never falls back to a vendor URL. To run with no server at all, set '
          + 'K2_OFFLINE=true.');
      }
      if (!this.token && !this._tokenEnc && !this.stsSigner) {
        throw new K2Error(
          K2ErrorCode.MISSING_TOKEN,
          'K2: no token configured. Set K2_TOKEN, or K2_TOKEN_FILE, or K2_TOKEN_ENC, or pass '
          + 'token:.\n'
          + `Reading from ${this.baseUrl} needs a token minted in Admin → Tokens, scoped to this `
          + 'app and environment.');
      }
    }

    this.store = this.offlineCacheEnabled
      ? new K2ConfigStore({
        dir: options.configDir,
        file: options.configFile,
        maxAgeMs: parseDuration(options.offlineMaxAge),
        sdkVersion: SDK_VERSION,
      })
      : undefined;

    /** @type {Map<string, { config: K2Configuration, expiresAt: number }>} */
    this._ttlCache = new Map();
    this._announced = new Set();
    this._legacySwept = false;
    /**
     * The app slug the SERVER resolved on the last successful fetch. `app`/`K2_APP` is optional,
     * so without this a fallback read would have nothing to validate the file's `_k2.app`
     * against — and would serve a co-located app's config silently. Learning it from the server
     * closes that for any process that fetched successfully at least once. Setting `K2_APP` is
     * still what makes it a checked invariant from the very first (cold, offline) read.
     */
    this._learnedApp = undefined;
  }

  /**
   * Full resolved configuration for `environment`.
   *
   * `offline: true` reads the local file and never contacts the server. Otherwise the server is
   * fetched, the local file refreshed, and — only on an availability failure — the local file
   * served as the last-known-good. Auth failures (401/403/404/421) always surface: a valid file
   * sitting on disk is deliberately declined, because an auth failure is not an outage.
   *
   * @param {string} [environment] @returns {Promise<K2Configuration>}
   */
  async getConfiguration(environment = this._requireEnv()) {
    if (this.offline) {
      const hit = this.store.load(environment, { app: this.application, required: true });
      this._announceFile(environment, hit);
      return K2Configuration.fromFile(
        hit.header.org ?? this.organization, hit.header.app ?? this.application, environment, hit.properties);
    }

    try {
      const body = this.stsSigner
        ? await this._sendSts(this._stsCurrentPath(environment))
        : await this._send(this._currentPath(environment), await this._token());
      const cfg = K2Configuration.fromResponse(body);
      const written = this._persist(environment, cfg);
      this._announceServer(environment, cfg, written);
      return cfg;
    } catch (e) {
      if (this.store && e instanceof K2Error && e.isAvailabilityError()) {
        const hit = this._loadForFallback(environment, e);
        if (hit) {
          this._warn(
            `K2: ${this.baseUrl} unreachable (${e.outageDetail}) — serving `
            + `${Object.keys(hit.properties).length} keys for env '${environment}' from ${hit.path} `
            + `(written ${humanAge(hit.ageMs)} ago)`);
          return K2Configuration.fromProperties(environment, hit.properties);
        }
        if (e.code === K2ErrorCode.UNREACHABLE || e.code === K2ErrorCode.TIMEOUT) {
          throw new K2Error(
            e.code,
            `K2: ${this.baseUrl} is unreachable (${e.message}) and no offline file exists for env `
            + `'${environment}' at ${this.store.writeTarget(environment)}.\n`
            + 'The application has no configuration. Start K2, or provide an offline file.',
            e.statusCode, e);
        }
      }
      throw e;
    }
  }

  /**
   * Configuration served from the in-memory TTL cache when fresh, else re-fetched.
   * @param {string} [environment] @returns {Promise<K2Configuration>}
   */
  async getCachedConfiguration(environment = this._requireEnv()) {
    if (!this.cacheTtlMs || this.cacheTtlMs <= 0) return this.getConfiguration(environment);
    const now = Date.now();
    const entry = this._ttlCache.get(environment);
    if (entry && now < entry.expiresAt) return entry.config;
    try {
      const fresh = await this.getConfiguration(environment);
      this._ttlCache.set(environment, { config: fresh, expiresAt: now + this.cacheTtlMs });
      return fresh;
    } catch (e) {
      if (entry) return entry.config;
      throw e;
    }
  }

  /**
   * Single property value for `key`, or `undefined` if unset.
   * @param {string} environment @param {string} key @returns {Promise<unknown>}
   */
  async getProperty(environment, key) {
    if (this.offline) {
      const hit = this.store.load(environment, { app: this.application, required: true });
      return Object.prototype.hasOwnProperty.call(hit.properties, key) ? hit.properties[key] : undefined;
    }
    if (this.stsSigner) {
      const stsPath = `/api/config/sts/${enc(this._requireAppForSts())}/${enc(environment)}/properties/${enc(key)}`;
      const body = await this._sendSts(stsPath);
      return body == null ? undefined : body.value;
    }
    const body = await this._send(this._propertyPath(environment, key), await this._token());
    return body == null ? undefined : body.value;
  }

  /**
   * String convenience over getProperty.
   * @param {string} environment @param {string} key @param {string} [fallback]
   * @returns {Promise<string|undefined>}
   */
  async getString(environment, key, fallback) {
    const v = await this.getProperty(environment, key);
    return v === undefined || v === null ? fallback : String(v);
  }

  /**
   * Subscribe to configuration changes for `environment` and call `handler(config)` whenever
   * the platform reports one. Returns an `unsubscribe()` function.
   *
   * Transport is Server-Sent Events over plain `fetch` — no new dependency, and it survives
   * ALBs and proxies. The stream carries a *signal*, not values: on `config.changed` the SDK
   * re-fetches `/current`, so secrets never sit on a long-lived connection and a client that
   * missed events while disconnected self-heals on reconnect.
   *
   * Never fails the application: if the stream cannot be established (an older server, a proxy
   * that strips SSE), the SDK falls back to polling at `cacheTtlMs` and says so once. With
   * `offline: true` hot reload is meaningless, so no stream is opened.
   *
   * @param {string} environment
   * @param {(config: K2Configuration) => void} handler
   * @returns {() => void} unsubscribe
   */
  watch(environment = this._requireEnv(), handler = () => {}) {
    if (this.offline) {
      this._info(`K2: hot reload is off for env '${environment}' — K2_OFFLINE=true means there is `
        + 'no server to subscribe to.');
      return () => {};
    }

    let stopped = false;
    let stopStream = () => {};
    let pollTimer;

    const refresh = async () => {
      try {
        const cfg = await this.getConfiguration(environment);
        if (this.cacheTtlMs > 0) {
          this._ttlCache.set(environment, { config: cfg, expiresAt: Date.now() + this.cacheTtlMs });
        }
        if (!stopped) handler(cfg);
      } catch (e) {
        this._warn(`K2: hot-reload refresh for env '${environment}' failed: ${e.message}`);
      }
    };

    // `cacheTtlMs: 0` means "no TTL cache", not "poll as fast as the event loop allows" —
    // fall back to the default interval rather than hammering the platform.
    const pollEveryMs = this.cacheTtlMs > 0 ? this.cacheTtlMs : DEFAULT_CACHE_TTL_MS;

    const poll = (why) => {
      if (stopped || pollTimer) return;
      this._info(`K2: change stream unavailable for env '${environment}' (${why}) — falling back to `
        + `polling every ${Math.round(pollEveryMs / 1000)}s.`);
      pollTimer = setInterval(refresh, pollEveryMs);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    };

    if (!this.hotReload) {
      poll('hotReload disabled');
    } else {
      stopStream = openConfigStream({
        url: this.baseUrl + this._streamPath(environment),
        init: () => this._streamInit(),
        onEvent: refresh,
        onUnavailable: poll,
        onRetry: (attemptMs) => this._info(
          `K2: change stream for env '${environment}' dropped — reconnecting in ${Math.round(attemptMs / 1000)}s.`),
        isStopped: () => stopped,
      });
    }

    return () => {
      stopped = true;
      stopStream();
      if (pollTimer) clearInterval(pollTimer);
    };
  }

  // ---- internals ----

  /** Write the file after a successful fetch; returns the path written (or undefined). */
  _persist(environment, cfg) {
    if (!this.store) return undefined;
    const app = cfg.application ?? this.application;
    if (app) this._learnedApp = app;
    const written = this.store.save(environment, cfg.properties, {
      org: cfg.organization ?? this.organization,
      app,
    });
    if (written && !this._legacySwept) {
      this._legacySwept = true;
      K2ConfigStore.unlinkLegacy(environment);
    }
    return written;
  }

  /**
   * Load the file for the outage fallback.
   *
   * Returns null when there is simply **no** file — the caller then reports the outage itself.
   * But when a file *is* present and cannot be used, its own error is raised rather than
   * swallowed. Reporting the generic "no offline file exists" instead would be both untrue
   * (one exists) and precisely the silent failure this format replaced K2C1 to remove: a
   * `K2_FILE_APP_MISMATCH` naming both apps is the whole point of the app-in-the-file design,
   * and it is worthless if the outage path quietly downgrades it to a WARN.
   *
   * The outage is folded into the message, because both facts matter: the server was gone
   * AND the fallback was unusable.
   */
  _loadForFallback(environment, outage) {
    try {
      return this.store.load(environment, { app: this.application ?? this._learnedApp });
    } catch (e) {
      if (!(e instanceof K2Error)) throw e;
      throw new K2Error(
        e.code,
        `${e.message}\nThe platform at ${this.baseUrl} was also unreachable (${outage.outageDetail}), so `
        + 'this file was the last-known-good the SDK tried to fall back to.',
        e.statusCode, e);
    }
  }

  /** One INFO line per environment on the first successful read — never silent. */
  _announceServer(environment, cfg, written) {
    if (this._announced.has(environment)) return;
    this._announced.add(environment);
    const app = cfg.application ?? this.application ?? 'this token\'s app';
    const where = written ? `offline file: ${written}` : 'offline file: off';
    this._info(
      `K2: loaded ${Object.keys(cfg.properties).length} keys for app '${app}' env '${environment}' `
      + `from ${this.baseUrl}\n    (${where}, hot reload: ${this.hotReload ? 'on' : 'off'})`);
  }

  _announceFile(environment, hit) {
    if (this._announced.has(environment)) return;
    this._announced.add(environment);
    this._info(
      `K2: loaded ${Object.keys(hit.properties).length} keys for app `
      + `'${hit.header.app ?? this.application ?? 'unknown'}' env '${environment}' from ${hit.path} `
      + `(K2_OFFLINE=true, written ${humanAge(hit.ageMs)} ago)`);
    if (hit.ageMs !== undefined && hit.ageMs > 86_400_000) {
      this._warn(`K2: ${hit.path} was written ${humanAge(hit.ageMs)} ago.`);
    }
  }

  _info(msg) { this._log(msg); }

  _warn(msg) { this._log(msg); }

  /**
   * Resolve the effective token once (plaintext, K2_TOKEN_FILE, or K2_TOKEN_ENC decrypted via
   * KMS). The file rung is already resolved at construction — a named-but-unreadable secret
   * mount must break at boot, not on the first read an hour later.
   */
  async _token() {
    if (this.token) return this.token;
    if (this._tokenEnc) {
      if (!this._tokenPromise) this._tokenPromise = Promise.resolve(this._tokenDecryptor(this._tokenEnc));
      this.token = await this._tokenPromise;
      return this.token;
    }
    throw new K2Error(
      K2ErrorCode.MISSING_TOKEN,
      'K2: no token configured. Set K2_TOKEN, or K2_TOKEN_FILE, or K2_TOKEN_ENC, or pass token:.');
  }

  _currentPath(environment) {
    return this.application
      ? `/api/config/token/${enc(this.application)}/${enc(environment)}/current`
      : `/api/config/token/${enc(environment)}/current`;
  }

  _streamPath(environment) {
    if (this.stsSigner) {
      return `/api/config/sts/${enc(this._requireAppForSts())}/${enc(environment)}/stream`;
    }
    return this.application
      ? `/api/config/token/${enc(this.application)}/${enc(environment)}/stream`
      : `/api/config/token/${enc(environment)}/stream`;
  }

  /**
   * The connect request for `watch()`, rebuilt on every attempt. Token auth is a header; STS auth
   * is a freshly signed envelope POSTed as the body, because a SigV4 signature is only
   * minutes-fresh and every reconnect therefore needs a new one.
   */
  async _streamInit() {
    if (this.stsSigner) {
      return {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
        body: JSON.stringify(await this.stsSigner()),
      };
    }
    const bearer = await this._token();
    return {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'X-API-Token': bearer,
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    };
  }

  _propertyPath(environment, key) {
    return this.application
      ? `/api/config/token/${enc(this.application)}/${enc(environment)}/properties/${enc(key)}`
      : `/api/config/token/${enc(environment)}/properties/${enc(key)}`;
  }

  _stsCurrentPath(environment) {
    return `/api/config/sts/${enc(this._requireAppForSts())}/${enc(environment)}/current`;
  }

  _requireAppForSts() {
    if (!this.application) {
      throw new K2Error(
        K2ErrorCode.INVALID_MODE,
        'K2: STS auth is org-scoped — set K2_APP (the k2 app slug) so the client can name the app it reads.');
    }
    return this.application;
  }

  /**
   * The default environment. Deliberately raised at read time, not at construction: a client
   * legitimately serves several environments via `getConfiguration(env)`, so requiring a default
   * up front would break that API. Every other config error does fail at construction.
   */
  _requireEnv() {
    if (!this.defaultEnvironment) {
      throw new K2Error(
        K2ErrorCode.MISSING_ENV,
        'K2: no environment configured. Set K2_ENV, or pass env:, or call '
        + "getConfiguration('dev') with an explicit environment.");
    }
    return this.defaultEnvironment;
  }

  /** POST a signed sts:GetCallerIdentity envelope and return the parsed body. */
  async _sendSts(path) {
    const signed = await this.stsSigner();
    return this._request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(signed),
    });
  }

  /** @param {string} path @param {string} token @returns {Promise<any>} */
  async _send(path, token) {
    return this._request(path, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-API-Token': token,
        Accept: 'application/json',
      },
    });
  }

  async _request(path, init) {
    const url = this.baseUrl + path;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let resp;
    try {
      resp = await safeFetch(url, { ...init, signal: controller.signal });
    } catch (e) {
      const timedOut = e.name === 'AbortError' || e.name === 'TimeoutError';
      throw new K2Error(
        timedOut ? K2ErrorCode.TIMEOUT : K2ErrorCode.UNREACHABLE,
        timedOut
          ? `K2: ${url} did not respond within ${this.requestTimeoutMs}ms.`
          : `K2: ${url} is unreachable (${causeDetail(e)}).`,
        -1, e);
    } finally {
      clearTimeout(timer);
    }
    return this._parse(url, resp);
  }

  async _parse(url, resp) {
    const code = resp.status;
    if (code === 401 || code === 403) {
      throw new K2Error(
        code === 401 ? K2ErrorCode.UNAUTHORIZED : K2ErrorCode.FORBIDDEN,
        `K2: token rejected (${code}) by ${url}.\n`
        + 'The token may be revoked, expired, or scoped to a different app or environment.\n'
        + 'The offline file was NOT used — an auth failure is not an outage.', code);
    }
    if (isRedirect(code)) {
      throw new K2Error(
        K2ErrorCode.REQUEST_FAILED,
        `K2: ${url} returned a redirect (${code}) that was not followed, because it would have sent `
        + 'the token to a different host or over plain http.\nSet the base URL to the platform\'s '
        + 'final address.', code);
    }
    if (code === 404) {
      throw new K2Error(
        K2ErrorCode.NOT_FOUND,
        `K2: ${url} returned 404. The app or environment does not exist on this platform, or the `
        + 'token is scoped elsewhere.\nThe offline file was NOT used — a 404 is not an outage.', code);
    }
    if (code === 421) {
      throw new K2Error(
        K2ErrorCode.HOST_NOT_LICENSED,
        `K2: ${this.baseUrl} refused the request host (421) — this host is not licensed. It must `
        + 'match the platform public host (K2_PUBLIC_HOST). See LICENSE_BINDING_DESIGN.md.\n'
        + 'The offline file was NOT used — a licensing refusal is not an outage.', code);
    }
    if (code >= 500) {
      throw new K2Error(
        K2ErrorCode.SERVER_ERROR,
        `K2: ${url} returned HTTP ${code} — ${truncate(await safeText(resp))}`, code);
    }
    if (code < 200 || code >= 300) {
      throw new K2Error(
        K2ErrorCode.REQUEST_FAILED,
        `K2: ${url} returned HTTP ${code} — ${truncate(await safeText(resp))}`, code);
    }
    try {
      return await resp.json();
    } catch (e) {
      throw new K2Error(
        K2ErrorCode.SERVER_ERROR,
        `K2: could not parse the response from ${url}: ${e.message}`, code, e);
    }
  }
}

/**
 * Build a K2Client from explicit options or environment variables. Options override env vars.
 *
 * Env: K2_BASE_URL, K2_TOKEN, K2_TOKEN_FILE, K2_TOKEN_ENC, K2_ENV, K2_ORG, K2_APP, K2_OFFLINE,
 * K2_OFFLINE_CACHE, K2_HOT_RELOAD, K2_CONFIG_DIR, K2_CONFIG_FILE, K2_OFFLINE_MAX_AGE,
 * K2_CACHE_TTL, K2_STS_ENABLED.
 *
 * Deprecated one release: K2_SOURCE (→ K2_OFFLINE) and K2_CACHE_DIR (→ K2_CONFIG_DIR).
 *
 * @param {object} [options] @returns {K2Client}
 */
export function createClient(options = {}) {
  const env = process.env;
  // `...options` FIRST, so it carries through the options this function does not name
  // (requestTimeoutMs, logger, stsSigner, tokenDecryptor…) without clobbering the resolved
  // values below. Spreading it last would let an explicitly-undefined field —
  // `createClient({ app: cfg.app })` where `cfg.app` is unset — wipe out the env fallback.
  const merged = {
    ...options,
    baseUrl: options.baseUrl ?? env.K2_BASE_URL,
    token: options.token ?? env.K2_TOKEN,
    tokenFile: options.tokenFile ?? env.K2_TOKEN_FILE,
    tokenEnc: options.tokenEnc ?? env.K2_TOKEN_ENC,
    env: options.env ?? env.K2_ENV,
    org: options.org ?? env.K2_ORG,
    app: options.app ?? env.K2_APP,
    offline: options.offline ?? resolveOffline(env),
    offlineCache: options.offlineCache ?? bool(env.K2_OFFLINE_CACHE, true),
    hotReload: options.hotReload ?? boolOrUndefined(env.K2_HOT_RELOAD),
    configDir: options.configDir ?? env.K2_CONFIG_DIR ?? deprecatedCacheDir(env),
    configFile: options.configFile ?? env.K2_CONFIG_FILE,
    offlineMaxAge: options.offlineMaxAge ?? env.K2_OFFLINE_MAX_AGE,
    cacheTtlMs: options.cacheTtlMs ?? parseDuration(env.K2_CACHE_TTL),
    sts: options.sts ?? (env.K2_STS_ENABLED === 'true' || env.K2_STS_ENABLED === '1'),
  };
  return new K2Client(merged);
}

/**
 * The token held in `file`, stripped of surrounding whitespace.
 *
 * Docker and Kubernetes secret mounts almost always end in a newline, and a token never has
 * meaningful surrounding whitespace, so the contents are stripped before use.
 *
 * A file that cannot be read, or that is empty once stripped, is a `K2_TOKEN_FILE_UNREADABLE` —
 * never a silent fallthrough to "no token". The operator named a file; if it does not hold a
 * token, that is the failure worth reporting, not the generic missing-token message it would
 * otherwise become.
 *
 * @param {string} file @returns {string} the token, never blank
 */
function readTokenFile(file) {
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (e) {
    throw new K2Error(
      K2ErrorCode.TOKEN_FILE_UNREADABLE,
      `K2: the token file '${file}' could not be read (${e.message}).\n`
      + 'K2_TOKEN_FILE must name a readable file containing the SDK token.', -1, e);
  }
  const token = contents.trim();
  if (!token) {
    throw new K2Error(
      K2ErrorCode.TOKEN_FILE_UNREADABLE,
      `K2: the token file '${file}' is empty.\n`
      + 'K2_TOKEN_FILE must name a file containing the SDK token.');
  }
  return token;
}

/**
 * `K2_OFFLINE`, or the deprecated `K2_SOURCE` mapped onto it:
 * `file`→true, `server`→false, `auto`→true when a file exists for the env, else false.
 */
function resolveOffline(env) {
  if (env.K2_OFFLINE !== undefined) return bool(env.K2_OFFLINE, false);
  const source = env.K2_SOURCE ? String(env.K2_SOURCE).trim().toLowerCase() : undefined;
  if (!source) return false;
  deprecate(`K2_SOURCE=${source} is deprecated — use K2_OFFLINE=true|false. `
    + 'It will be removed in the next minor release.');
  if (source === 'file') return true;
  if (source === 'server') return false;
  if (source === 'auto') {
    const store = new K2ConfigStore({ dir: env.K2_CONFIG_DIR, file: env.K2_CONFIG_FILE });
    return env.K2_ENV ? !!store.resolve(env.K2_ENV) : false;
  }
  return false;
}

function deprecatedCacheDir(env) {
  if (!env.K2_CACHE_DIR) return undefined;
  deprecate('K2_CACHE_DIR is deprecated — use K2_CONFIG_DIR. It will be removed in the next minor release.');
  return env.K2_CACHE_DIR;
}

function bool(v, dflt) {
  if (v === undefined || v === null || String(v).trim() === '') return dflt;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function boolOrUndefined(v) {
  return v === undefined || v === null || String(v).trim() === '' ? undefined : bool(v, false);
}

function deprecate(msg) {
  process.stderr.write(`[k2-sdk] WARN ${msg}\n`);
}

function enc(s) {
  return encodeURIComponent(s);
}

function truncate(s) {
  if (!s) return '';
  return s.length <= 300 ? s : s.slice(0, 300) + '…';
}

async function safeText(resp) {
  try { return await resp.text(); } catch { return ''; }
}
