// Type definitions for @keykosh/sdk

/**
 * Stable error codes (OFFLINE_AND_HOTRELOAD_DESIGN.md §3). Only `K2_UNREACHABLE`,
 * `K2_TIMEOUT` and `K2_SERVER_ERROR` fall back to the local config file — an auth failure
 * is not an outage.
 */
export type K2ErrorCodeValue =
  | 'K2_MISSING_BASE_URL'
  | 'K2_MISSING_TOKEN'
  | 'K2_TOKEN_FILE_UNREADABLE'
  | 'K2_MISSING_ENV'
  | 'K2_INVALID_MODE'
  | 'K2_FILE_NOT_FOUND'
  | 'K2_FILE_MALFORMED'
  | 'K2_FILE_APP_MISMATCH'
  | 'K2_FILE_STALE'
  | 'K2_FILE_UNMANAGED'
  | 'K2_FILE_NOT_WRITABLE'
  | 'K2_UNAUTHORIZED'
  | 'K2_FORBIDDEN'
  | 'K2_NOT_FOUND'
  | 'K2_HOST_NOT_LICENSED'
  | 'K2_UNREACHABLE'
  | 'K2_TIMEOUT'
  | 'K2_SERVER_ERROR'
  | 'K2_REQUEST_FAILED';

export const K2ErrorCode: Readonly<Record<string, K2ErrorCodeValue>>;

export class K2Error extends Error {
  code: K2ErrorCodeValue;
  statusCode: number;
  cause?: unknown;
  constructor(code: K2ErrorCodeValue, message: string, statusCode?: number, cause?: unknown);
  isAvailabilityError(): boolean;
  /** `CODE: reason` for logs — names the underlying transport failure when there was one. */
  readonly outageDetail: string;
}

/** Innermost reason for a transport rejection — unwraps `fetch`'s opaque `fetch failed`. */
export function causeDetail(err: unknown): string;

export class K2Configuration {
  environment: string;
  properties: Record<string, unknown>;
  metadata: Record<string, unknown>;
  constructor(environment: string, properties: Record<string, unknown>, metadata?: Record<string, unknown>);
  organization?: string;
  application?: string;
  static fromResponse(body: any): K2Configuration;
  static fromProperties(environment: string, properties: Record<string, unknown>): K2Configuration;
  static fromFile(organization: string | undefined, application: string | undefined, environment: string, properties: Record<string, unknown>): K2Configuration;
  has(key: string): boolean;
  getString(key: string, fallback?: string): string | undefined;
  getNumber(key: string, fallback?: number): number | undefined;
  getBoolean(key: string, fallback?: boolean): boolean | undefined;
  toObject(): Record<string, unknown>;
}

/** The `_k2` header at the top of a `k2config-<env>.json` file. */
export interface K2FileHeader {
  org?: string | null;
  app?: string | null;
  env?: string;
  /** True only on SDK-written files. Set it to false to take ownership; the SDK then refuses to write. */
  managed?: boolean;
  fetchedAt?: string;
  sdk?: string;
}

export interface K2ConfigStoreOptions {
  /** K2_CONFIG_DIR. */
  dir?: string;
  /** K2_CONFIG_FILE — one exact path, wins over everything. */
  file?: string;
  /** K2_OFFLINE_MAX_AGE in milliseconds — hard-refuse a file older than this. */
  maxAgeMs?: number;
  sdkVersion?: string;
}

export interface K2FileHit {
  properties: Record<string, unknown>;
  header: K2FileHeader;
  path: string;
  ageMs?: number;
}

/**
 * The local `k2config-<env>.json` store. Resolution order: `$K2_CONFIG_FILE`,
 * `./k2config-<env>.json`, `$K2_CONFIG_DIR/k2config-<env>.json`, `~/.k2/config/k2config-<env>.json`.
 */
export class K2ConfigStore {
  constructor(opts?: K2ConfigStoreOptions);
  candidates(environment: string): string[];
  resolve(environment: string): string | undefined;
  writeTarget(environment: string): string;
  load(environment: string, opts?: { app?: string; required?: boolean }): K2FileHit | null;
  save(environment: string, properties: Record<string, unknown>, meta?: { org?: string; app?: string }): string | undefined;
  static unlinkLegacy(environment: string): void;
}

/** A signed sts:GetCallerIdentity envelope relayed to AWS STS by k2. */
export interface SignedStsRequest {
  url: string;
  headers: Record<string, string[]>;
  body: string;
}

/** Sign sts:GetCallerIdentity from ambient AWS credentials (needs AWS_REGION + creds). */
export function awsStsSigner(): Promise<SignedStsRequest>;

/** SigV4-sign the fixed GetCallerIdentity POST (deterministic given creds). Exported for tests. */
export function signGetCallerIdentity(
  region: string,
  creds: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
  now?: Date,
): SignedStsRequest;

export interface K2ClientOptions {
  /** Platform URL (required unless `offline`). */
  baseUrl?: string;
  /** SDK token — or use tokenFile / tokenEnc / sts / offline. */
  token?: string;
  /**
   * Path to a file holding the token (K2_TOKEN_FILE), for Docker/Kubernetes secret mounts.
   * Used only when `token` is unset; read once at construction and stripped of surrounding
   * whitespace. Unreadable or empty ⇒ `K2_TOKEN_FILE_UNREADABLE`.
   */
  tokenFile?: string;
  /** KMS-encrypted token ciphertext (K2_TOKEN_ENC), decrypted at first use. */
  tokenEnc?: string;
  /** Override the tokenEnc decryptor (defaults to AWS KMS). */
  tokenDecryptor?: (ciphertextBase64: string) => Promise<string> | string;
  /** Org slug — stamped into the local file's `_k2.org`. */
  org?: string;
  /** App slug — optional; when set, validated against the file's `_k2.app`. */
  app?: string;
  /** true ⇒ never contact the server; the local file is the source of truth. Default false. */
  offline?: boolean;
  /** Keep a local `k2config-<env>.json` at all. Default true. */
  offlineCache?: boolean;
  /** Subscribe to the change stream in `watch()`. Default: true when `offline` is false. */
  hotReload?: boolean;
  /** K2_CONFIG_DIR. */
  configDir?: string;
  /** K2_CONFIG_FILE — one exact path. */
  configFile?: string;
  /** Hard-refuse a local file older than this, e.g. `'7d'` or a millisecond count. */
  offlineMaxAge?: string | number;
  /** Authenticate with an AWS STS workload identity — no token. Org-scoped, so `app` is required. */
  sts?: boolean;
  /** Custom STS signer (defaults to awsStsSigner when `sts` is true). */
  stsSigner?: () => Promise<SignedStsRequest>;
  env?: string;
  requestTimeoutMs?: number;
  /** In-memory TTL, and the `watch()` polling interval when the stream is unavailable. Default 300000. */
  cacheTtlMs?: number;
  /** Where the SDK's INFO/WARN lines go. Default: stderr. */
  logger?: (line: string) => void;
}

export class K2Client {
  baseUrl?: string;
  token?: string;
  defaultEnvironment?: string;
  organization?: string;
  application?: string;
  offline: boolean;
  offlineCacheEnabled: boolean;
  hotReload: boolean;
  store?: K2ConfigStore;
  constructor(options: K2ClientOptions);
  getConfiguration(environment?: string): Promise<K2Configuration>;
  getCachedConfiguration(environment?: string): Promise<K2Configuration>;
  getProperty(environment: string, key: string): Promise<unknown>;
  getString(environment: string, key: string, fallback?: string): Promise<string | undefined>;
  /** Subscribe to config changes; returns an unsubscribe function. */
  watch(environment?: string, handler?: (config: K2Configuration) => void): () => void;
}

/**
 * Build from options, falling back to env vars: K2_BASE_URL, K2_TOKEN, K2_TOKEN_FILE,
 * K2_TOKEN_ENC, K2_ENV, K2_ORG, K2_APP, K2_OFFLINE, K2_OFFLINE_CACHE, K2_HOT_RELOAD,
 * K2_CONFIG_DIR, K2_CONFIG_FILE, K2_OFFLINE_MAX_AGE, K2_CACHE_TTL, K2_STS_ENABLED.
 */
export function createClient(options?: Partial<K2ClientOptions>): K2Client;
