import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Last-known-good config snapshot on local disk, used as a fallback when the platform
 * is unreachable. One file per environment under the cache dir (default `~/.k2/cache`,
 * override with `K2_CACHE_DIR`).
 *
 * At rest the snapshot is **encrypted (AES-256-GCM), integrity-sealed (HMAC-SHA256), and
 * TTL-bounded**, with both keys derived from the SDK token — so rotating the token
 * invalidates the snapshot and a file written under one token is unreadable under another.
 *
 * The binary file format is byte-compatible with the Java SDK's `K2C1` format:
 *   magic("K2C1")[4] · expiresAt[8 BE] · iv[12] · ciphertextLen[4 BE] · ciphertext[N] · hmac[32]
 * where ciphertext = AES-256-GCM(plaintext) followed by the 16-byte GCM tag, and the HMAC
 * covers everything before it.
 */
export class OfflineConfigCache {
  static MAGIC = Buffer.from('K2C1', 'ascii');
  static IV_LEN = 12;
  static TAG_LEN = 16;
  static HMAC_LEN = 32;
  static DEFAULT_TTL_MILLIS = 24 * 60 * 60 * 1000;

  /** @param {{ cacheDir?: string, ttlMillis?: number }} [opts] */
  constructor(opts = {}) {
    this.cacheDir = opts.cacheDir || OfflineConfigCache.defaultDir();
    this.ttlMillis = opts.ttlMillis ?? OfflineConfigCache.DEFAULT_TTL_MILLIS;
  }

  static defaultDir() {
    const override = process.env.K2_CACHE_DIR;
    if (override && override.trim()) return override;
    return path.join(os.homedir(), '.k2', 'cache');
  }

  /**
   * Write the resolved properties for `environment`. Best-effort: never throws — a cache
   * write must not break the application.
   * @param {string} environment @param {string} token @param {Record<string, unknown>} properties
   */
  save(environment, token, properties) {
    if (!properties || !token) return;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      tryChmod(this.cacheDir, 0o700);

      const plaintext = Buffer.from(JSON.stringify(properties), 'utf8');
      const aesKey = deriveKey(token, 'k2-cache-aes-v1');
      const hmacKey = deriveKey(token, 'k2-cache-hmac-v1');

      const iv = crypto.randomBytes(OfflineConfigCache.IV_LEN);
      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const ciphertext = Buffer.concat([ct, cipher.getAuthTag()]); // Java appends the tag

      const expiresAt = this.ttlMillis > 0 ? BigInt(Date.now() + this.ttlMillis) : 0n;

      const head = Buffer.alloc(OfflineConfigCache.MAGIC.length + 8 + OfflineConfigCache.IV_LEN + 4);
      let off = OfflineConfigCache.MAGIC.copy(head, 0);
      head.writeBigInt64BE(expiresAt, off); off += 8;
      off += iv.copy(head, off);
      head.writeUInt32BE(ciphertext.length, off);

      const body = Buffer.concat([head, ciphertext]);
      const mac = crypto.createHmac('sha256', hmacKey).update(body).digest();
      const out = Buffer.concat([body, mac]);

      const tmp = path.join(this.cacheDir, `.k2-${process.pid}-${Date.now()}.tmp`);
      fs.writeFileSync(tmp, out, { mode: 0o600 });
      fs.renameSync(tmp, this.#fileFor(environment)); // atomic replace
    } catch (e) {
      process.stderr.write(`[k2-sdk] offline cache write failed for env '${environment}': ${e.message}\n`);
    }
  }

  /**
   * Read the last-known properties for `environment`, verifying integrity + TTL. Returns
   * null when absent, tampered, wrong-token, or stale — only a valid fresh snapshot is served.
   * @param {string} environment @param {string} token @returns {Record<string, unknown>|null}
   */
  load(environment, token) {
    if (!token) return null;
    const file = this.#fileFor(environment);
    let raw;
    try {
      raw = fs.readFileSync(file);
    } catch {
      return null; // no snapshot
    }
    const { MAGIC, IV_LEN, HMAC_LEN, TAG_LEN } = OfflineConfigCache;
    const headerMin = MAGIC.length + 8 + IV_LEN + 4 + HMAC_LEN;
    if (raw.length < headerMin) {
      warn(environment, 'is truncated; refusing');
      return null;
    }
    try {
      const aesKey = deriveKey(token, 'k2-cache-aes-v1');
      const hmacKey = deriveKey(token, 'k2-cache-hmac-v1');

      const bodyLen = raw.length - HMAC_LEN;
      const expectedMac = crypto.createHmac('sha256', hmacKey).update(raw.subarray(0, bodyLen)).digest();
      const actualMac = raw.subarray(bodyLen);
      if (expectedMac.length !== actualMac.length || !crypto.timingSafeEqual(expectedMac, actualMac)) {
        warn(environment, 'failed integrity check; refusing (tampered or wrong token)');
        return null;
      }

      let off = 0;
      if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) return null;
      off += MAGIC.length;
      const expiresAt = raw.readBigInt64BE(off); off += 8;
      if (expiresAt > 0n && BigInt(Date.now()) > expiresAt) {
        warn(environment, 'is past its TTL; refusing (stale)');
        return null;
      }
      const iv = raw.subarray(off, off + IV_LEN); off += IV_LEN;
      const ctLen = raw.readUInt32BE(off); off += 4;
      const ciphertext = raw.subarray(off, off + ctLen);
      if (ciphertext.length !== ctLen) return null;

      const ct = ciphertext.subarray(0, ciphertext.length - TAG_LEN);
      const tag = ciphertext.subarray(ciphertext.length - TAG_LEN);
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
      return JSON.parse(plaintext.toString('utf8'));
    } catch {
      warn(environment, 'could not be decrypted; refusing (wrong token or corruption)');
      return null;
    }
  }

  #fileFor(environment) {
    const safe = String(environment).replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(this.cacheDir, `config-${safe}.json.enc`);
  }
}

function deriveKey(token, info) {
  // Single HMAC-SHA256 pass over (token || info); the token is already high-entropy.
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(info, 'utf8').digest();
}

function tryChmod(target, mode) {
  try { fs.chmodSync(target, mode); } catch { /* non-POSIX; ignore */ }
}

function warn(environment, msg) {
  process.stderr.write(`[k2-sdk] offline snapshot for env '${environment}' ${msg}\n`);
}
