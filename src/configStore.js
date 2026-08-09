import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { K2Error, K2ErrorCode } from './errors.js';

/**
 * The local config file — `k2config-<env>.json` (OFFLINE_AND_HOTRELOAD_DESIGN.md §2).
 *
 * One plaintext, self-describing file per environment, serving both personas:
 *
 *   - **prod** (`K2_OFFLINE=false`, the default): the SDK writes it on every successful fetch
 *     and reads it only when the platform is unreachable. The server is the source of truth.
 *   - **dev** (`K2_OFFLINE=true`): the developer owns the file and the SDK never contacts a
 *     server. Flip `_k2.managed` to `false` and the SDK will refuse to overwrite it.
 *
 * Resolution order, first hit wins:
 *
 *   $K2_CONFIG_FILE                     exact path — alone when set
 *   ./k2config-<env>.json               repo-local — the dev case
 *   $K2_CONFIG_DIR/k2config-<env>.json  or, when unset, ~/.k2/config/k2config-<env>.json
 *
 * The app identity lives *inside* the file (`_k2.app`), not in its name — so `K2_APP` stays
 * optional (it is needed to *validate*, not to *locate*), the filename is one predictable
 * string to gitignore, and two apps sharing a directory fail loudly with
 * `K2_FILE_APP_MISMATCH` instead of silently serving each other's config.
 *
 * Mechanics: file mode 0600, directory 0700, atomic write (temp + rename) so a concurrent
 * reader sees the old or the new file, never a partial one.
 */
export class K2ConfigStore {
  /**
   * @param {object} [opts]
   * @param {string} [opts.dir]        K2_CONFIG_DIR — where the file lives
   * @param {string} [opts.file]       K2_CONFIG_FILE — one exact path, wins over everything
   * @param {number} [opts.maxAgeMs]   K2_OFFLINE_MAX_AGE — hard-refuse a file older than this
   * @param {string} [opts.sdkVersion] stamped into `_k2.sdk`
   */
  constructor(opts = {}) {
    this.configDir = trimmed(opts.dir);
    this.configFile = trimmed(opts.file);
    this.maxAgeMs = opts.maxAgeMs ?? undefined;
    this.sdkVersion = opts.sdkVersion || 'node';
    this._warnedNotWritable = false;
  }

  /**
   * Candidate paths for `environment`, in resolution order.
   *
   * **An explicit location is exclusive.** `K2_CONFIG_FILE` means *that* file and nothing else;
   * `K2_CONFIG_DIR` means that directory (plus the repo-local override, which is per-repo so it
   * can never be another app's file). Only when neither is set does the machine default
   * `~/.k2/config` come into play. Falling back to a directory the operator did not name is
   * exactly the silent surprise this format exists to remove: a stale file left in a home
   * directory would quietly satisfy a read that should have failed loudly.
   */
  candidates(environment) {
    const name = fileName(environment);
    if (this.configFile) return [this.configFile];
    return dedupe([
      path.resolve(process.cwd(), name),
      path.join(this.configDir || defaultDir(), name),
    ]);
  }

  /** The first candidate that exists, or undefined. */
  resolve(environment) {
    return this.candidates(environment).find((p) => existsFile(p));
  }

  /**
   * Where a write goes: the file that already resolves (so a repo-local file is updated in
   * place rather than shadowed by a stale one under `~/.k2/config`), else the explicit
   * `K2_CONFIG_FILE`/`K2_CONFIG_DIR`, else the machine default. The SDK never *creates* a
   * repo-local file — that is the developer's deliberate `cp`.
   */
  writeTarget(environment) {
    const existing = this.resolve(environment);
    if (existing) return existing;
    if (this.configFile) return this.configFile;
    const dir = this.configDir || defaultDir();
    return path.join(dir, fileName(environment));
  }

  /**
   * Read the file for `environment`.
   *
   * @param {string} environment
   * @param {object} [opts]
   * @param {string} [opts.app]      when set, validated against `_k2.app`
   * @param {boolean} [opts.required] `K2_OFFLINE=true` — a missing file is a hard error
   * @returns {{properties: Record<string, unknown>, header: object, path: string, ageMs: number|undefined}|null}
   */
  load(environment, opts = {}) {
    const file = this.resolve(environment);
    if (!file) {
      if (!opts.required) return null;
      throw new K2Error(
        K2ErrorCode.FILE_NOT_FOUND,
        `K2: K2_OFFLINE=true but no config file was found for env '${environment}'. Looked in:\n`
        + this.candidates(environment).map((p) => `  ${p}`).join('\n')
        + '\nRun once with K2_OFFLINE=false to have the SDK write this file for you, then '
        + 'set _k2.managed to false to take ownership of it.');
    }

    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new K2Error(
        K2ErrorCode.FILE_MALFORMED,
        `K2: ${file} could not be read as JSON (${e.message}).\n`
        + 'A broken config file is a bug, not an outage — the SDK will not fall back to the '
        + 'server or serve partial values. Fix or delete the file.', -1, e);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new K2Error(
        K2ErrorCode.FILE_MALFORMED,
        `K2: ${file} is not a K2 config document — expected an object with a 'properties' key.`);
    }

    const header = (doc._k2 && typeof doc._k2 === 'object') ? doc._k2 : {};
    const properties = doc.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
      throw new K2Error(
        K2ErrorCode.FILE_MALFORMED,
        `K2: ${file} has no 'properties' object. The expected shape is\n`
        + '  { "_k2": { "org": …, "app": …, "env": … }, "properties": { "key": "value" } }');
    }

    if (opts.app && header.app && String(header.app) !== String(opts.app)) {
      throw new K2Error(
        K2ErrorCode.FILE_APP_MISMATCH,
        `K2: ${file} belongs to app '${header.app}', but this client is configured for app `
        + `'${opts.app}' (K2_APP).\n`
        + 'Two apps cannot share one config directory — set K2_CONFIG_DIR per app, or keep the '
        + 'file in each repo.');
    }

    const ageMs = ageOf(header.fetchedAt);
    if (this.maxAgeMs && this.maxAgeMs > 0 && ageMs !== undefined && ageMs > this.maxAgeMs) {
      throw new K2Error(
        K2ErrorCode.FILE_STALE,
        `K2: ${file} was written ${humanAge(ageMs)} ago, beyond the K2_OFFLINE_MAX_AGE limit of `
        + `${humanAge(this.maxAgeMs)}.\n`
        + 'Refresh it by running once against a reachable platform, or raise/unset '
        + 'K2_OFFLINE_MAX_AGE.');
    }

    return { properties, header, path: file, ageMs };
  }

  /**
   * Write the resolved properties for `environment`.
   *
   * Best-effort by design: a read-only root filesystem (`readOnlyRootFilesystem: true` is
   * common in hardened Docker/Kubernetes) must never break the app. A failed write is logged
   * once at WARN and then suppressed — never retried per-fetch, never thrown. The app runs
   * normally with no offline fallback, which is what the operator chose.
   *
   * Refuses to overwrite a file the developer owns (`_k2.managed` absent or false) — that is
   * what kills "my hand-edits vanished".
   *
   * @returns {string|undefined} the path written, or undefined if nothing was written
   */
  save(environment, properties, meta = {}) {
    if (!properties) return undefined;
    const file = this.writeTarget(environment);

    if (existsFile(file)) {
      let existing;
      try {
        existing = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        existing = undefined; // unreadable ⇒ treat as ours to replace
      }
      if (existing && typeof existing === 'object' && existing._k2 && existing._k2.managed !== true) {
        throw new K2Error(
          K2ErrorCode.FILE_UNMANAGED,
          `K2: refusing to overwrite ${file} — its _k2.managed is not true, so it is owned by you, `
          + 'not by the SDK.\n'
          + 'Set K2_OFFLINE=true to read it and never write it, or set _k2.managed to true to hand '
          + 'the file back to the SDK.');
      }
    }

    const doc = {
      _k2: {
        org: meta.org ?? null,
        app: meta.app ?? null,
        env: environment,
        managed: true,
        fetchedAt: new Date().toISOString(),
        sdk: this.sdkVersion,
      },
      properties,
    };

    const dir = path.dirname(file);
    try {
      fs.mkdirSync(dir, { recursive: true });
      tryChmod(dir, 0o700);
      const tmp = path.join(dir, `.k2config-${process.pid}-${Date.now()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file); // atomic replace
      return file;
    } catch (e) {
      if (!this._warnedNotWritable) {
        this._warnedNotWritable = true;
        warn(`${K2ErrorCode.FILE_NOT_WRITABLE}: cannot write ${file} (${e.message}). `
          + 'Running with no offline fallback. Mount a writable volume at that path, or set '
          + 'K2_OFFLINE_CACHE=false to silence this.');
      }
      return undefined;
    }
  }

  /**
   * Remove legacy K2C1 (`config-<env>.json.enc`) and pre-K2C1 plaintext (`config-<env>.json`)
   * files left in `~/.k2/cache` by SDKs before this format. One opportunistic sweep on the
   * first successful write; failures are ignored.
   */
  static unlinkLegacy(environment) {
    const safe = String(environment).replace(/[^A-Za-z0-9._-]/g, '_');
    const cacheDir = trimmed(process.env.K2_CACHE_DIR) || path.join(os.homedir(), '.k2', 'cache');
    for (const name of [`config-${safe}.json.enc`, `config-${safe}.json`]) {
      try { fs.unlinkSync(path.join(cacheDir, name)); } catch { /* absent or not ours */ }
    }
  }
}

/** `~/.k2/config`, or the platform equivalent. `K2_CONFIG_DIR` is applied by the caller. */
export function defaultDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'k2', 'config');
  }
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, 'k2', 'config');
  return path.join(os.homedir(), '.k2', 'config');
}

/** `7d`, `12h`, `30m`, `45s`, or bare milliseconds → milliseconds. Undefined when unset. */
export function parseDuration(value) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  const s = String(value).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2] || 'ms';
  const factor = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit];
  return n * factor;
}

export function fileName(environment) {
  const safe = String(environment).replace(/[^A-Za-z0-9._-]/g, '_');
  return `k2config-${safe}.json`;
}

export function humanAge(ms) {
  if (ms === undefined) return 'unknown';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const min = Math.round(s / 60);
  if (min < 90) return `${min}m`;
  const h = Math.round(min / 60);
  if (h < 36) return `${h}h`;
  return `${Math.round(h / 24)} days`;
}

function ageOf(fetchedAt) {
  if (!fetchedAt) return undefined;
  const t = Date.parse(fetchedAt);
  return Number.isNaN(t) ? undefined : Math.max(0, Date.now() - t);
}

function existsFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function trimmed(v) {
  return v && String(v).trim() ? String(v).trim() : undefined;
}

function dedupe(list) {
  return [...new Set(list)];
}

function tryChmod(target, mode) {
  try { fs.chmodSync(target, mode); } catch { /* non-POSIX; ignore */ }
}

function warn(msg) {
  process.stderr.write(`[k2-sdk] WARN ${msg}\n`);
}
