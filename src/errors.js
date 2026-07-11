/**
 * Error thrown by the KeyKosh SDK. `statusCode` is the HTTP status when the failure
 * came from the platform, or -1 for a transport/configuration error.
 */
export class K2Error extends Error {
  /** @param {string} message @param {number} [statusCode] @param {unknown} [cause] */
  constructor(message, statusCode = -1, cause = undefined) {
    super(message);
    this.name = 'K2Error';
    this.statusCode = statusCode;
    if (cause !== undefined) this.cause = cause;
  }

  /** Availability failures (transport or 5xx) are eligible for offline-cache fallback. */
  isAvailabilityError() {
    return this.statusCode === -1 || this.statusCode >= 500;
  }
}
