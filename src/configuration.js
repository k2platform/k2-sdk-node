/**
 * Resolved configuration for one environment — a typed view over the property map
 * returned by `GET /api/config/token/{env}/current`.
 */
export class K2Configuration {
  /**
   * @param {string} environment
   * @param {Record<string, unknown>} properties
   * @param {Record<string, unknown>} [metadata]
   */
  constructor(environment, properties, metadata = {}) {
    this.environment = environment;
    this.properties = properties || {};
    this.metadata = metadata || {};
  }

  /** @param {Record<string, any>} body the parsed /current response */
  static fromResponse(body) {
    const cfg = new K2Configuration(
      body?.environment,
      body?.properties ?? {},
      body?.metadata ?? {},
    );
    // Carried through so the SDK can stamp the local file's `_k2.org`/`_k2.app` header from
    // what the server actually resolved, rather than from what the caller guessed.
    cfg.organization = body?.organization;
    cfg.application = body?.application;
    return cfg;
  }

  /** @param {string} environment @param {Record<string, unknown>} properties */
  static fromProperties(environment, properties) {
    return new K2Configuration(environment, properties ?? {});
  }

  /**
   * Configuration read from a local file source (§3b), carrying the org/app coordinates.
   * @param {string} organization @param {string} application
   * @param {string} environment @param {Record<string, unknown>} properties
   */
  static fromFile(organization, application, environment, properties) {
    const cfg = new K2Configuration(environment, properties ?? {});
    cfg.organization = organization;
    cfg.application = application;
    return cfg;
  }

  /** @returns {boolean} */
  has(key) {
    return Object.prototype.hasOwnProperty.call(this.properties, key);
  }

  /** @param {string} key @param {string} [fallback] @returns {string|undefined} */
  getString(key, fallback) {
    const v = this.properties[key];
    return v === undefined || v === null ? fallback : String(v);
  }

  /** @param {string} key @param {number} [fallback] @returns {number|undefined} */
  getNumber(key, fallback) {
    const v = this.properties[key];
    if (v === undefined || v === null) return fallback;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isNaN(n) ? fallback : n;
  }

  /** @param {string} key @param {boolean} [fallback] @returns {boolean|undefined} */
  getBoolean(key, fallback) {
    const v = this.properties[key];
    if (v === undefined || v === null) return fallback;
    if (typeof v === 'boolean') return v;
    return String(v).toLowerCase() === 'true';
  }

  /** The raw property map. */
  toObject() {
    return { ...this.properties };
  }
}
