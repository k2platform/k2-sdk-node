import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { K2Error } from './errors.js';

/**
 * Human-authored, offline-first local config source (design §3b). A plaintext JSON file the customer
 * places on the box — read directly, no server contact. Distinct from the managed encrypted
 * last-known-good cache (§3a): that is SDK-written and token-sealed; this is operator-written and
 * read first (per `source`).
 *
 * Layout — one file per app, per-env inside:
 *   <configDir>/<app>.k2.json
 *   { "org": "acme", "app": "test-app",
 *     "environments": { "dev": { "app.name": "x" }, "prod": { ... } } }
 */
export class K2ConfigFileSource {
  /**
   * @param {object} [opts]
   * @param {string} [opts.dir]   override config dir (K2_CONFIG_DIR); else the OS default
   * @param {string} [opts.file]  point at one exact file (K2_CONFIG_FILE); ignores dir + <app>.k2.json
   */
  constructor(opts = {}) {
    this.configDir = opts.dir && String(opts.dir).trim() ? String(opts.dir).trim() : undefined;
    this.configFile = opts.file && String(opts.file).trim() ? String(opts.file).trim() : undefined;
  }

  /** The file that would be read for `app` (or the explicit configFile). */
  fileFor(app) {
    if (this.configFile) return this.configFile;
    if (!app || !String(app).trim()) return undefined;
    const dir = this.configDir || K2ConfigFileSource.defaultDir();
    const safe = String(app).trim().replace(/[^A-Za-z0-9._-]/g, '_');
    return join(dir, `${safe}.k2.json`);
  }

  /** Whether a config file for `app` exists (used by source=auto). */
  hasFileFor(app) {
    const f = this.fileFor(app);
    return !!f && existsSync(f);
  }

  /**
   * Resolved properties for (org, app, env), or null when the file/env-block is absent. Throws when
   * the file is malformed or its org/app disagree with expectedOrg/expectedApp (loud mismatch).
   * @returns {Record<string, unknown>|null}
   */
  load(expectedOrg, expectedApp, env) {
    const f = this.fileFor(expectedApp);
    if (!f) {
      throw new K2Error('K2 file source needs an app name — set K2_APP (the k2 app slug), or point K2_CONFIG_FILE at one file');
    }
    if (!existsSync(f)) return null;
    let doc;
    try {
      doc = JSON.parse(readFileSync(f, 'utf8'));
    } catch (e) {
      throw new K2Error(`K2 config file '${f}' could not be parsed: ${e.message}`);
    }
    if (!doc || typeof doc !== 'object') return null;
    requireMatch('org', doc.org, expectedOrg, f);
    requireMatch('app', doc.app, expectedApp, f);
    const envs = doc.environments;
    if (!envs || typeof envs !== 'object') return null;
    return Object.prototype.hasOwnProperty.call(envs, env) ? envs[env] : null;
  }

  /**
   * OS-default config dir: K2_CONFIG_DIR if set, else $XDG_CONFIG_HOME/k2/config or ~/.k2/config on
   * POSIX, and %APPDATA%\k2\config on Windows.
   * @returns {string}
   */
  static defaultDir() {
    const override = process.env.K2_CONFIG_DIR;
    if (override && override.trim()) return override.trim();
    if (process.platform === 'win32' && process.env.APPDATA) {
      return join(process.env.APPDATA, 'k2', 'config');
    }
    if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, 'k2', 'config');
    return join(homedir(), '.k2', 'config');
  }
}

function requireMatch(field, actual, expected, f) {
  if (expected && String(expected).trim() && actual && String(actual).trim()
      && String(actual).trim().toLowerCase() !== String(expected).trim().toLowerCase()) {
    throw new K2Error(
      `K2 config file '${f}' ${field}='${actual}' does not match the configured ${field}='${expected}' `
      + `— check K2_${field.toUpperCase()} (the k2 slug, not the repo name)`);
  }
}
