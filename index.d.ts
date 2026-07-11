// Type definitions for @keykosh/sdk

export class K2Error extends Error {
  statusCode: number;
  cause?: unknown;
  constructor(message: string, statusCode?: number, cause?: unknown);
  isAvailabilityError(): boolean;
}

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

export interface OfflineConfigCacheOptions {
  cacheDir?: string;
  ttlMillis?: number;
}

export class OfflineConfigCache {
  cacheDir: string;
  ttlMillis: number;
  constructor(opts?: OfflineConfigCacheOptions);
  static defaultDir(): string;
  save(environment: string, token: string, properties: Record<string, unknown>): void;
  load(environment: string, token: string): Record<string, unknown> | null;
}

export interface K2ConfigFileSourceOptions {
  /** Override the config dir (K2_CONFIG_DIR); else the OS default. */
  dir?: string;
  /** Point at one exact file (K2_CONFIG_FILE); ignores dir + the <app>.k2.json convention. */
  file?: string;
}

/** Human-authored, offline-first local config source (§3b). */
export class K2ConfigFileSource {
  constructor(opts?: K2ConfigFileSourceOptions);
  fileFor(app?: string): string | undefined;
  hasFileFor(app?: string): boolean;
  load(expectedOrg: string | undefined, expectedApp: string | undefined, env: string): Record<string, unknown> | null;
  static defaultDir(): string;
}

export type K2Source = 'file' | 'server' | 'auto';

/** A signed sts:GetCallerIdentity envelope relayed to AWS STS by k2 (§1a). */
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
  /** Platform URL (required unless source==='file'). */
  baseUrl?: string;
  /** SDK token — or use tokenEnc / source==='file'. */
  token?: string;
  /** KMS-encrypted token ciphertext (K2_TOKEN_ENC), decrypted at first use. */
  tokenEnc?: string;
  /** Override the tokenEnc decryptor (defaults to AWS KMS). */
  tokenDecryptor?: (ciphertextBase64: string) => Promise<string> | string;
  /** Org slug (required for the file source). */
  org?: string;
  /** App slug — the k2 slug, NOT the repo name (org tokens / file source). */
  app?: string;
  /** Resolution mode: file | server | auto (default). */
  source?: K2Source;
  /** File-source dir (K2_CONFIG_DIR). */
  configDir?: string;
  /** Exact file (K2_CONFIG_FILE). */
  configFile?: string;
  /** Pre-built file source (else built from configDir/configFile). */
  fileSource?: K2ConfigFileSource;
  /** Authenticate with an AWS STS workload identity (§1a) — no token. Org-scoped, so `app` is required. */
  sts?: boolean;
  /** Custom STS signer (defaults to awsStsSigner when `sts` is true). */
  stsSigner?: () => Promise<SignedStsRequest>;
  env?: string;
  requestTimeoutMs?: number;
  cacheTtlMs?: number;
  offlineCache?: boolean | OfflineConfigCache;
}

export class K2Client {
  baseUrl?: string;
  token?: string;
  defaultEnvironment?: string;
  organization?: string;
  application?: string;
  source: K2Source;
  constructor(options: K2ClientOptions);
  getConfiguration(environment?: string): Promise<K2Configuration>;
  getCachedConfiguration(environment?: string): Promise<K2Configuration>;
  getProperty(environment: string, key: string): Promise<unknown>;
  getString(environment: string, key: string, fallback?: string): Promise<string | undefined>;
}

/**
 * Build from options, falling back to env vars: K2_BASE_URL, K2_TOKEN, K2_TOKEN_ENC, K2_ENV,
 * K2_ORG, K2_APP, K2_SOURCE, K2_CONFIG_DIR, K2_CONFIG_FILE.
 */
export function createClient(options?: Partial<K2ClientOptions>): K2Client;
