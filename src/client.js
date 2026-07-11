import { K2Error } from './errors.js';
import { K2Configuration } from './configuration.js';
import { OfflineConfigCache } from './offlineCache.js';
import { K2ConfigFileSource } from './configFileSource.js';
import { kmsDecrypt } from './kmsDecrypt.js';
import { awsStsSigner } from './stsSigner.js';

/**
 * Client for reading configuration from a self-hosted KeyKosh (K2) platform.
 *
 * Auth: an SDK token (app- or org-scoped) via `Authorization: Bearer` / `X-API-Token`, or a
 * KMS-envelope token (`tokenEnc`, §1b). Reads resolve in the order **local file → server → managed
 * cache → defaults** (design §3c). The SDK talks to exactly one host — your own platform.
 *
 * Endpoints:
 *   - app-scoped token : GET /api/config/token/{env}/current
 *   - org-scoped token : GET /api/config/token/{app}/{env}/current   (app named via `app`/K2_APP, §2b)
 */
export class K2Client {
  /**
   * @param {object} options
   * @param {string} [options.baseUrl]      platform URL (required unless source==='file')
   * @param {string} [options.token]        SDK token (or use tokenEnc / source==='file')
   * @param {string} [options.tokenEnc]     KMS-encrypted token ciphertext (K2_TOKEN_ENC), decrypted at first use
   * @param {(ct:string)=>Promise<string>} [options.tokenDecryptor] override for tokenEnc (defaults to AWS KMS)
   * @param {string} [options.org]          org slug (required for the file source)
   * @param {string} [options.app]          app slug — the k2 slug, NOT the repo name (org tokens / file source)
   * @param {'file'|'server'|'auto'} [options.source='auto'] resolution mode
   * @param {string} [options.configDir]    file-source dir (K2_CONFIG_DIR)
   * @param {string} [options.configFile]   exact file (K2_CONFIG_FILE)
   * @param {K2ConfigFileSource} [options.fileSource] pre-built file source (else built from configDir/configFile)
   * @param {boolean} [options.sts]         authenticate with an AWS STS workload identity (§1a) — no token
   * @param {()=>Promise<{url:string,headers:Record<string,string[]>,body:string}>} [options.stsSigner] custom STS signer
   * @param {string} [options.env]          default environment for the no-arg reads
   * @param {number} [options.requestTimeoutMs=10000]
   * @param {number} [options.cacheTtlMs]   in-memory TTL caching for getCachedConfiguration
   * @param {boolean|OfflineConfigCache} [options.offlineCache] last-known-good fallback (true ⇒ ~/.k2/cache)
   */
  constructor(options = {}) {
    this.source = options.source || 'auto';
    this.organization = options.org || undefined;
    this.application = options.app || undefined;
    this.fileSource = options.fileSource
      || new K2ConfigFileSource({ dir: options.configDir, file: options.configFile });
    this.stsSigner = options.stsSigner || (options.sts ? awsStsSigner : undefined);

    const serverPossible = this.source !== 'file';
    if (serverPossible && (!options.baseUrl || !String(options.baseUrl).trim())) {
      throw new K2Error(
        'K2 baseUrl is required — set it to your platform URL (e.g. http://localhost:8080 or '
        + 'https://k2.acme.com). The SDK never falls back to a vendor URL.');
    }
    this.baseUrl = options.baseUrl ? String(options.baseUrl).replace(/\/+$/, '') : undefined;

    this.token = options.token || undefined;
    this._tokenEnc = options.tokenEnc || undefined;
    this._tokenDecryptor = options.tokenDecryptor || kmsDecrypt;
    this._tokenPromise = undefined;
    if (serverPossible && this.source !== 'file' && !this.token && !this._tokenEnc) {
      // Not a hard throw yet — file source (auto) may satisfy the read. Enforced at fetch time.
    }

    this.defaultEnvironment = options.env || undefined;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10000;
    this.cacheTtlMs = options.cacheTtlMs;
    this.offlineCache = options.offlineCache === true
      ? new OfflineConfigCache()
      : (options.offlineCache || undefined);
    /** @type {Map<string, { config: K2Configuration, expiresAt: number }>} */
    this._ttlCache = new Map();
  }

  /**
   * Full resolved configuration for `environment`. Resolution: local file → server → managed cache.
   * @param {string} [environment] @returns {Promise<K2Configuration>}
   */
  async getConfiguration(environment = this._requireEnv()) {
    const fromFile = this._resolveFromFile(environment);
    if (fromFile) return K2Configuration.fromFile(this.organization, this.application, environment, fromFile);

    if (this.stsSigner) {
      // STS auth: no static token, so the token-sealed offline cache doesn't apply (STS is online).
      const body = await this._sendSts(this._stsCurrentPath(environment));
      return K2Configuration.fromResponse(body);
    }

    const token = await this._token();
    const path = this._currentPath(environment);
    try {
      const body = await this._send(path, token);
      const cfg = K2Configuration.fromResponse(body);
      // Offline cache is un-gated (all tiers). The server's offlineCacheAllowed flag is ignored (§0).
      if (this.offlineCache) this.offlineCache.save(environment, token, cfg.properties);
      return cfg;
    } catch (e) {
      if (this.offlineCache && e instanceof K2Error && e.isAvailabilityError()) {
        const cached = this.offlineCache.load(environment, token);
        if (cached) return K2Configuration.fromProperties(environment, cached);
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
    const fromFile = this._resolveFromFile(environment);
    if (fromFile) return Object.prototype.hasOwnProperty.call(fromFile, key) ? fromFile[key] : undefined;
    if (this.stsSigner) {
      const stsPath = `/api/config/sts/${enc(this._requireAppForSts())}/${enc(environment)}/properties/${enc(key)}`;
      const body = await this._sendSts(stsPath);
      return body == null ? undefined : body.value;
    }
    const token = await this._token();
    const path = this._propertyPath(environment, key);
    const body = await this._send(path, token);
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

  /** Properties for `environment` from the local file source, honoring `source`. */
  _resolveFromFile(environment) {
    if (!this.fileSource || this.source === 'server') return null;
    if (this.source === 'auto' && !this.fileSource.hasFileFor(this.application)) return null;
    const props = this.fileSource.load(this.organization, this.application, environment);
    if (props == null && this.source === 'file') {
      throw new K2Error(
        `K2 source=file but no config for env '${environment}' in ${this.fileSource.fileFor(this.application)} `
        + `— add an 'environments.${environment}' block`);
    }
    return props;
  }

  /** Resolve the effective token once (plaintext, or K2_TOKEN_ENC decrypted via KMS). */
  async _token() {
    if (this.token) return this.token;
    if (this._tokenEnc) {
      if (!this._tokenPromise) this._tokenPromise = Promise.resolve(this._tokenDecryptor(this._tokenEnc));
      this.token = await this._tokenPromise;
      return this.token;
    }
    throw new K2Error('K2 token is required — supply K2_TOKEN, K2_TOKEN_ENC, or a local file source.');
  }

  _currentPath(environment) {
    return this.application
      ? `/api/config/token/${enc(this.application)}/${enc(environment)}/current`
      : `/api/config/token/${enc(environment)}/current`;
  }

  _stsCurrentPath(environment) {
    return `/api/config/sts/${enc(this._requireAppForSts())}/${enc(environment)}/current`;
  }

  _requireAppForSts() {
    if (!this.application) {
      throw new K2Error('STS auth is org-scoped — set K2_APP (the k2 app slug) so the client can name the app it reads.');
    }
    return this.application;
  }

  /** POST a signed sts:GetCallerIdentity envelope (§1a) and return the parsed body. */
  async _sendSts(path) {
    const signed = await this.stsSigner();
    const url = this.baseUrl + path;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(signed),
        signal: controller.signal,
      });
    } catch (e) {
      throw new K2Error(`K2 STS request to ${path} failed: ${e.message}`, -1, e);
    } finally {
      clearTimeout(timer);
    }
    return this._parse(path, resp);
  }

  async _parse(path, resp) {
    const code = resp.status;
    if (code === 401 || code === 403) {
      throw new K2Error(`K2 credential rejected (HTTP ${code}) for ${path} — check the identity and its scope`, code);
    }
    if (code === 404) throw new K2Error(`K2 config not found (HTTP 404) for ${path}`, code);
    if (code === 421) {
      throw new K2Error(
        `K2 rejected the request host (HTTP 421) for ${this.baseUrl} — baseUrl host is not licensed; `
        + 'it must match the platform public host (K2_PUBLIC_HOST).', code);
    }
    if (code < 200 || code >= 300) {
      throw new K2Error(`K2 request to ${path} failed: HTTP ${code} — ${truncate(await safeText(resp))}`, code);
    }
    try {
      return await resp.json();
    } catch (e) {
      throw new K2Error(`Failed to parse K2 response from ${path}: ${e.message}`, code, e);
    }
  }

  _propertyPath(environment, key) {
    return this.application
      ? `/api/config/token/${enc(this.application)}/${enc(environment)}/properties/${enc(key)}`
      : `/api/config/token/${enc(environment)}/properties/${enc(key)}`;
  }

  _requireEnv() {
    if (!this.defaultEnvironment) {
      throw new K2Error('No default environment configured — set { env } or pass an environment argument.');
    }
    return this.defaultEnvironment;
  }

  /** @param {string} path @param {string} token @returns {Promise<any>} */
  async _send(path, token) {
    const url = this.baseUrl + path;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let resp;
    try {
      resp = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-API-Token': token,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
    } catch (e) {
      throw new K2Error(`K2 request to ${path} failed: ${e.message}`, -1, e);
    } finally {
      clearTimeout(timer);
    }
    return this._parse(path, resp);
  }
}

/**
 * Build a K2Client from explicit options or environment variables. Options override env vars.
 * Env: K2_BASE_URL, K2_TOKEN, K2_TOKEN_ENC, K2_ENV, K2_ORG, K2_APP, K2_SOURCE, K2_CONFIG_DIR,
 * K2_CONFIG_FILE, K2_CACHE_DIR.
 * @param {object} [options] @returns {K2Client}
 */
export function createClient(options = {}) {
  const merged = {
    baseUrl: options.baseUrl ?? process.env.K2_BASE_URL,
    token: options.token ?? process.env.K2_TOKEN,
    tokenEnc: options.tokenEnc ?? process.env.K2_TOKEN_ENC,
    env: options.env ?? process.env.K2_ENV,
    org: options.org ?? process.env.K2_ORG,
    app: options.app ?? process.env.K2_APP,
    source: options.source ?? (process.env.K2_SOURCE ? process.env.K2_SOURCE.toLowerCase() : undefined),
    configDir: options.configDir ?? process.env.K2_CONFIG_DIR,
    configFile: options.configFile ?? process.env.K2_CONFIG_FILE,
    sts: options.sts ?? (process.env.K2_STS_ENABLED === 'true' || process.env.K2_STS_ENABLED === '1'),
    ...options,
  };
  return new K2Client(merged);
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
