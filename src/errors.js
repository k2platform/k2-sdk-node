/**
 * Stable error codes (OFFLINE_AND_HOTRELOAD_DESIGN.md §3). These are the SDK's public
 * debugging surface: greppable, documentable, and stable across message rewording. The
 * three SDKs use the identical set.
 *
 * Classes:
 *   config       — a misconfiguration; raised when the client is CONSTRUCTED, not on first read
 *   file         — something about the local `k2config-<env>.json`
 *   auth         — the platform rejected the credential; NEVER falls back to the local file
 *   availability — the platform could not be reached; falls back to the local file when present
 */
export const K2ErrorCode = Object.freeze({
  MISSING_BASE_URL: 'K2_MISSING_BASE_URL',
  MISSING_TOKEN: 'K2_MISSING_TOKEN',
  TOKEN_FILE_UNREADABLE: 'K2_TOKEN_FILE_UNREADABLE',
  MISSING_ENV: 'K2_MISSING_ENV',
  INVALID_MODE: 'K2_INVALID_MODE',

  FILE_NOT_FOUND: 'K2_FILE_NOT_FOUND',
  FILE_MALFORMED: 'K2_FILE_MALFORMED',
  FILE_APP_MISMATCH: 'K2_FILE_APP_MISMATCH',
  FILE_STALE: 'K2_FILE_STALE',
  FILE_UNMANAGED: 'K2_FILE_UNMANAGED',
  FILE_NOT_WRITABLE: 'K2_FILE_NOT_WRITABLE',

  UNAUTHORIZED: 'K2_UNAUTHORIZED',
  FORBIDDEN: 'K2_FORBIDDEN',
  NOT_FOUND: 'K2_NOT_FOUND',
  HOST_NOT_LICENSED: 'K2_HOST_NOT_LICENSED',

  UNREACHABLE: 'K2_UNREACHABLE',
  TIMEOUT: 'K2_TIMEOUT',
  SERVER_ERROR: 'K2_SERVER_ERROR',

  /**
   * Residual bucket: the platform answered with a non-2xx the table above doesn't name (an
   * unexpected 4xx). Reachable-and-refusing, so it is NOT an availability error and never
   * serves the local file.
   */
  REQUEST_FAILED: 'K2_REQUEST_FAILED',
});

/**
 * A readable reason for a raw transport rejection.
 *
 * `fetch` reports every transport failure as the same `TypeError: fetch failed` and puts the
 * real reason on `.cause`, so a TLS verification failure, a DNS miss and a refused connection
 * are indistinguishable without unwrapping it. Returns the innermost message, prefixed with the
 * OpenSSL/libuv code (`CERT_HAS_EXPIRED`, `ENOTFOUND`, …) when one is present.
 *
 * @param {unknown} err @returns {string}
 */
export function causeDetail(err) {
  let current = err;
  for (let depth = 0; depth < 4 && current && current.cause && current.cause !== current; depth += 1) {
    current = current.cause;
  }
  if (!current) return String(err);
  const message = current.message || String(current);
  return current.code ? `${current.code}: ${message}` : message;
}

/** The only codes eligible for local-file fallback — everything else is a real failure. */
const AVAILABILITY_CODES = new Set([
  K2ErrorCode.UNREACHABLE,
  K2ErrorCode.TIMEOUT,
  K2ErrorCode.SERVER_ERROR,
]);

/**
 * Error thrown by the KeyKosh SDK.
 *
 * `code` is the stable {@link K2ErrorCode}; `statusCode` is the HTTP status when the failure
 * came from the platform, or -1 for a transport/configuration/file error.
 */
export class K2Error extends Error {
  /**
   * @param {string} code   a {@link K2ErrorCode} value
   * @param {string} message  what was attempted, what happened, and what to do
   * @param {number} [statusCode]
   * @param {unknown} [cause]
   */
  constructor(code, message, statusCode = -1, cause = undefined) {
    super(message);
    this.name = 'K2Error';
    this.code = code;
    this.statusCode = statusCode;
    if (cause !== undefined) this.cause = cause;
  }

  /**
   * Whether the platform was unreachable (as opposed to reachable and refusing). Only these
   * are eligible for the local-file fallback — an auth failure is not an outage, so a valid
   * file sitting on disk is deliberately declined.
   */
  isAvailabilityError() {
    return AVAILABILITY_CODES.has(this.code);
  }

  /**
   * A short `CODE: reason` for logs, naming the underlying transport failure when there was one.
   *
   * The degraded paths — serving the local file, or reporting that the file was unusable — used
   * to log the code alone. `K2_UNREACHABLE` covers a DNS failure, a refused connection and a
   * **TLS verification failure** alike, so the operator saw "unreachable" for what was really an
   * expired certificate or an internal CA missing from `NODE_EXTRA_CA_CERTS`, with nothing to
   * tell them apart. That is a misconfiguration wearing an outage's clothes.
   *
   * Falls back to the bare code when there is no cause to name (a 5xx, say).
   *
   * @returns {string}
   */
  get outageDetail() {
    if (this.cause === undefined || this.cause instanceof K2Error) return this.code;
    return `${this.code}: ${causeDetail(this.cause)}`;
  }
}
