import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  K2Configuration, K2Client, K2ConfigStore, K2Error, K2ErrorCode,
  createClient, signGetCallerIdentity,
} from '../src/index.js';

let passed = 0;
function ok(name) { passed++; process.stdout.write(`  ✓ ${name}\n`); }

const quiet = () => {};
/** Run `fn`, expect it to throw, and return the error (assert.throws returns undefined). */
function caught(fn) {
  try { fn(); } catch (e) { return e; }
  throw new assert.AssertionError({ message: 'expected a throw, got none' });
}
/** Await `promise`, expect it to reject, and return the error. */
const rejected = (promise) => promise.then(() => { throw new Error('expected a rejection'); }, (e) => e);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k2-sdk-test-'));
const tmp = (name) => fs.mkdtempSync(path.join(tmpDir, name + '-'));

/** A server that answers /current, and (optionally) streams SSE from /stream. */
function fakeK2({ properties = { k: 'v' }, status = 200, org = 'acme', app = 'billing' } = {}) {
  const streams = new Set();
  let lastPath = null;
  let lastAuth = null;
  const server = http.createServer((req, res) => {
    lastPath = req.url;
    lastAuth = req.headers.authorization;
    if (req.url.endsWith('/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': connected\n\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end('{"error":"nope"}');
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ organization: org, application: app, environment: 'prod', properties }));
  });
  return {
    server,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    push(event) {
      for (const res of streams) {
        res.write(`event: config.changed\ndata: ${JSON.stringify(event)}\n\n`);
      }
    },
    setProperties(p) { properties = p; },
    get lastPath() { return lastPath; },
    get lastAuth() { return lastAuth; },
    get openStreams() { return streams.size; },
    async stop() {
      for (const res of streams) res.end();
      await new Promise((r) => server.close(r));
    },
  };
}

// --- config store: write → read round-trip, plaintext + self-describing ---
{
  const dir = tmp('store');
  const store = new K2ConfigStore({ dir });
  const props = { 'db.url': 'jdbc:postgresql://db/app', 'feature.x': true, 'pool.size': 10 };
  const written = store.save('prod', props, { org: 'acme', app: 'billing' });
  assert.strictEqual(written, path.join(dir, 'k2config-prod.json'), 'standard filename, env-keyed');

  const doc = JSON.parse(fs.readFileSync(written, 'utf8'));
  assert.deepStrictEqual(doc.properties, props);
  assert.strictEqual(doc._k2.app, 'billing');
  assert.strictEqual(doc._k2.org, 'acme');
  assert.strictEqual(doc._k2.env, 'prod');
  assert.strictEqual(doc._k2.managed, true, 'SDK-written files are managed');
  assert.ok(doc._k2.fetchedAt, 'header carries a write timestamp');

  const hit = store.load('prod', { app: 'billing' });
  assert.deepStrictEqual(hit.properties, props);
  ok('config store round-trips a plaintext, self-describing k2config-<env>.json');

  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(written).mode & 0o777, 0o600, 'file is 0600');
    ok('file is written 0600');
  }
}

// --- resolution order: repo-local beats ~/.k2/config, K2_CONFIG_FILE beats both ---
{
  const dir = tmp('resolve');
  const store = new K2ConfigStore({ dir });
  // Nothing configured: repo-local, then the machine default.
  const implicitOrder = new K2ConfigStore().candidates('dev');
  assert.strictEqual(implicitOrder[0], path.resolve(process.cwd(), 'k2config-dev.json'), 'repo-local is first');
  assert.ok(implicitOrder[1].endsWith(path.join('.k2', 'config', 'k2config-dev.json')), 'machine default next');
  assert.strictEqual(implicitOrder.length, 2);

  // An explicit dir REPLACES the machine default rather than preceding it — a stale file in
  // ~/.k2/config must not quietly satisfy a read that should fail loudly.
  const order = store.candidates('dev');
  assert.deepStrictEqual(order,
    [path.resolve(process.cwd(), 'k2config-dev.json'), path.join(dir, 'k2config-dev.json')]);

  const exact = path.join(dir, 'somewhere-else.json');
  assert.deepStrictEqual(new K2ConfigStore({ dir, file: exact }).candidates('dev'), [exact],
    'K2_CONFIG_FILE means that file and nothing else');
  ok('file resolution: K2_CONFIG_FILE alone, else repo-local → (K2_CONFIG_DIR | ~/.k2/config)');
}

// --- _k2.managed ownership guard ---
{
  const dir = tmp('managed');
  const store = new K2ConfigStore({ dir });
  const file = path.join(dir, 'k2config-dev.json');
  fs.writeFileSync(file, JSON.stringify({
    _k2: { app: 'billing', env: 'dev', managed: false }, properties: { 'hand.edited': 'yes' },
  }));
  const err = caught(() => store.save('dev', { server: 'wins' }, { app: 'billing' }));
  assert.strictEqual(err.code, K2ErrorCode.FILE_UNMANAGED);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).properties, { 'hand.edited': 'yes' },
    'the hand-edited file must be untouched');
  ok('_k2.managed=false makes the SDK refuse to overwrite (no vanished hand-edits)');
}

// --- _k2.app mismatch is loud and names both apps ---
{
  const dir = tmp('mismatch');
  const store = new K2ConfigStore({ dir });
  store.save('dev', { a: 1 }, { app: 'shipping' });
  const err = caught(() => store.load('dev', { app: 'billing' }));
  assert.strictEqual(err.code, K2ErrorCode.FILE_APP_MISMATCH);
  assert.ok(err.message.includes('shipping') && err.message.includes('billing'),
    'the message must name both apps');
  ok('two apps in one directory fail with K2_FILE_APP_MISMATCH naming both');
}

// --- malformed file is a bug, not an outage ---
{
  const dir = tmp('malformed');
  fs.writeFileSync(path.join(dir, 'k2config-dev.json'), '{ not json');
  const err = caught(() => new K2ConfigStore({ dir }).load('dev'));
  assert.strictEqual(err.code, K2ErrorCode.FILE_MALFORMED);
  ok('malformed file raises K2_FILE_MALFORMED');

  const dir2 = tmp('noprops');
  fs.writeFileSync(path.join(dir2, 'k2config-dev.json'), JSON.stringify({ _k2: { app: 'x' } }));
  assert.strictEqual(caught(() => new K2ConfigStore({ dir: dir2 }).load('dev')).code,
    K2ErrorCode.FILE_MALFORMED, 'a file with no properties block is malformed');
  ok('file without a properties block raises K2_FILE_MALFORMED');
}

// --- K2_OFFLINE_MAX_AGE ---
{
  const dir = tmp('stale');
  const file = path.join(dir, 'k2config-dev.json');
  fs.writeFileSync(file, JSON.stringify({
    _k2: { app: 'billing', env: 'dev', managed: true, fetchedAt: new Date(Date.now() - 8 * 86400000).toISOString() },
    properties: { a: 1 },
  }));
  const err = caught(() => new K2ConfigStore({ dir, maxAgeMs: 7 * 86400000 }).load('dev'));
  assert.strictEqual(err.code, K2ErrorCode.FILE_STALE);
  assert.ok(/8 days/.test(err.message), 'the stale message carries the age');
  // No limit configured ⇒ old files still serve (refusing to boot during an outage is worse).
  assert.ok(new K2ConfigStore({ dir }).load('dev'), 'no max-age ⇒ an old file still serves');
  ok('K2_OFFLINE_MAX_AGE refuses an over-age file; unset means no hard TTL');
}

// --- the three flag combinations ---
{
  const dir = tmp('flags');
  // 1. offline=true + offlineCache=false is contradictory, at construction
  const err = caught(() => new K2Client({ offline: true, offlineCache: false, env: 'dev' }));
  assert.strictEqual(err.code, K2ErrorCode.INVALID_MODE);
  ok('offline=true with offlineCache=false raises K2_INVALID_MODE at construction');

  // 2. offline=true: no baseUrl or token needed at all
  fs.writeFileSync(path.join(dir, 'k2config-dev.json'), JSON.stringify({
    _k2: { org: 'acme', app: 'billing', env: 'dev', managed: false }, properties: { 'app.name': 'local' },
  }));
  const offlineClient = new K2Client({ offline: true, app: 'billing', configDir: dir, logger: quiet });
  const cfg = await offlineClient.getConfiguration('dev');
  assert.strictEqual(cfg.getString('app.name'), 'local');
  assert.strictEqual(cfg.organization, 'acme', 'org comes from the file header');
  ok('offline=true resolves with no server, no baseUrl, no token');

  // 3. offline=true with no file at all
  const missing = new K2Client({ offline: true, configDir: tmp('empty'), logger: quiet });
  const notFound = await rejected(missing.getConfiguration('dev'));
  assert.strictEqual(notFound.code, K2ErrorCode.FILE_NOT_FOUND);
  assert.ok(notFound.message.includes('k2config-dev.json'), 'the message lists where it looked');
  assert.ok(notFound.message.includes('K2_OFFLINE=false'), 'and how to generate one');
  ok('offline=true with no file raises K2_FILE_NOT_FOUND listing the search paths');

  // 4. offlineCache=false ⇒ nothing on disk
  const noCache = new K2Client({ baseUrl: 'http://127.0.0.1:1', token: 't', offlineCache: false, logger: quiet });
  assert.strictEqual(noCache.store, undefined, 'offlineCache=false means no store at all');
  ok('offlineCache=false keeps nothing on disk');
}

// --- construction fails fast on missing baseUrl / token ---
{
  assert.strictEqual(caught(() => new K2Client({ token: 't' })).code, K2ErrorCode.MISSING_BASE_URL);
  assert.strictEqual(caught(() => new K2Client({ baseUrl: 'http://x' })).code,
    K2ErrorCode.MISSING_TOKEN, 'a missing token must break at boot, not an hour later');
  const c = new K2Client({ baseUrl: 'http://localhost:8080/', token: 't', env: 'prod', offlineCache: false });
  assert.strictEqual(c.baseUrl, 'http://localhost:8080', 'trailing slash stripped');
  ok('K2_MISSING_BASE_URL / K2_MISSING_TOKEN are raised at construction');
}

// --- K2_TOKEN_FILE: the secret-mount credential ---
{
  const dir = tmp('tokenfile');
  const secret = path.join(dir, 'k2_token');
  // A mounted secret almost always ends in a newline; a token never has meaningful
  // surrounding whitespace, so the file contents are stripped before use.
  fs.writeFileSync(secret, '  k2_live_from_file\n');

  const fromFile = new K2Client({ baseUrl: 'http://x', tokenFile: secret, offlineCache: false });
  assert.strictEqual(fromFile.token, 'k2_live_from_file', 'file contents are stripped');
  ok('K2_TOKEN_FILE is read at construction and stripped of surrounding whitespace');

  // Precedence: explicit token → K2_TOKEN → K2_TOKEN_FILE → K2_TOKEN_ENC.
  const explicit = new K2Client({
    baseUrl: 'http://x', token: 'tok_explicit', tokenFile: secret, tokenEnc: 'Y2lwaGVy',
    offlineCache: false,
  });
  assert.strictEqual(explicit.token, 'tok_explicit', 'an explicit token wins over the file');

  const overEnc = new K2Client({
    baseUrl: 'http://x', tokenFile: secret, tokenEnc: 'Y2lwaGVy', offlineCache: false,
  });
  assert.strictEqual(overEnc.token, 'k2_live_from_file', 'the file wins over K2_TOKEN_ENC');
  assert.strictEqual(await overEnc._token(), 'k2_live_from_file',
    'and the KMS round trip is never made');

  const env = { K2_BASE_URL: 'http://x', K2_TOKEN: 'tok_env', K2_TOKEN_FILE: secret };
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  try {
    assert.strictEqual(createClient({ offlineCache: false }).token, 'tok_env',
      'K2_TOKEN wins over K2_TOKEN_FILE');
    delete process.env.K2_TOKEN;
    assert.strictEqual(createClient({ offlineCache: false }).token, 'k2_live_from_file',
      'K2_TOKEN_FILE is read by createClient when K2_TOKEN is unset');
  } finally {
    for (const k of Object.keys(env)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
  ok('credential precedence: token → K2_TOKEN → K2_TOKEN_FILE → K2_TOKEN_ENC');

  // A named file that holds no token must say so. Falling through to the generic
  // K2_MISSING_TOKEN would hide the actual fault: the mount is wrong, not absent.
  const missing = caught(() => new K2Client({
    baseUrl: 'http://x', tokenFile: path.join(dir, 'nope'), offlineCache: false,
  }));
  assert.strictEqual(missing.code, K2ErrorCode.TOKEN_FILE_UNREADABLE);
  assert.ok(missing.message.includes(path.join(dir, 'nope')), 'the message names the path');
  assert.ok(missing.message.includes('K2_TOKEN_FILE'), 'and the variable');

  const blank = path.join(dir, 'blank');
  fs.writeFileSync(blank, '\n  \n');
  const empty = caught(() => new K2Client({ baseUrl: 'http://x', tokenFile: blank, offlineCache: false }));
  assert.strictEqual(empty.code, K2ErrorCode.TOKEN_FILE_UNREADABLE, 'empty once stripped is unreadable');
  assert.ok(/empty/.test(empty.message), 'and says which of the two it was');
  ok('an unreadable or empty K2_TOKEN_FILE raises K2_TOKEN_FILE_UNREADABLE, never a silent fallthrough');

  assert.ok(caught(() => new K2Client({ baseUrl: 'http://x', offlineCache: false }))
    .message.includes('K2_TOKEN_FILE'), 'K2_MISSING_TOKEN must offer the file as an option');
  ok('K2_MISSING_TOKEN names K2_TOKEN_FILE among the ways to supply a credential');
}

// --- server read writes the file; unreachable server serves it ---
{
  const dir = tmp('fallback');
  const k2 = fakeK2({ properties: { 'db.url': 'postgres://real', n: 42 } });
  const base = await k2.start();

  const client = new K2Client({ baseUrl: base, token: 't', app: 'billing', configDir: dir, logger: quiet });
  const live = await client.getConfiguration('prod');
  assert.strictEqual(live.getString('db.url'), 'postgres://real');
  const written = path.join(dir, 'k2config-prod.json');
  assert.ok(fs.existsSync(written), 'a successful fetch writes the offline file');
  ok('a successful fetch writes k2config-<env>.json as a side effect');

  await k2.stop();
  const offline = new K2Client({ baseUrl: base, token: 't', app: 'billing', configDir: dir, logger: quiet });
  const served = await offline.getConfiguration('prod');
  assert.strictEqual(served.getString('db.url'), 'postgres://real', 'unreachable ⇒ serve the file');
  ok('an unreachable platform serves the last-known-good file');

  // The file exists but belongs to another app. The outage path must surface THAT — the
  // named, actionable diagnosis — not swallow it into a WARN and report the generic
  // "no offline file exists", which is untrue and is exactly the silence K2C1 was
  // replaced to remove.
  const wrongApp = new K2Client({ baseUrl: base, token: 't', app: 'shipping', configDir: dir, logger: quiet });
  const mism = await rejected(wrongApp.getConfiguration('prod'));
  assert.strictEqual(mism.code, K2ErrorCode.FILE_APP_MISMATCH,
    'an unusable file must not be downgraded to K2_UNREACHABLE');
  assert.ok(mism.message.includes('billing') && mism.message.includes('shipping'),
    'the message must still name both apps');
  assert.ok(/also unreachable/.test(mism.message), 'and must state that the platform was gone too');
  ok('during an outage an unusable file raises its OWN code, not K2_UNREACHABLE');
}

// --- the degraded log names the transport failure, not just the code ---
{
  // K2_UNREACHABLE covers a DNS failure, a refused connection and a rejected certificate
  // alike. Logging the code alone reports a misconfiguration as an outage — and the file
  // fallback then hides it by succeeding. `fetch` makes this worse: every transport failure
  // arrives as the same opaque `TypeError: fetch failed`, with the real reason on `.cause`.
  const fetchFailed = new TypeError('fetch failed');
  fetchFailed.cause = Object.assign(new Error('self-signed certificate'),
    { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  const tls = new K2Error(K2ErrorCode.UNREACHABLE, 'unreachable', -1, fetchFailed);
  assert.ok(tls.outageDetail.startsWith(`${K2ErrorCode.UNREACHABLE}:`), 'keep the code');
  assert.ok(tls.outageDetail.includes('DEPTH_ZERO_SELF_SIGNED_CERT'),
    'a rejected certificate must be named, not folded into a bare K2_UNREACHABLE');
  assert.ok(!tls.outageDetail.includes('fetch failed'),
    "fetch's opaque wrapper must be unwrapped, not reported");

  assert.strictEqual(new K2Error(K2ErrorCode.SERVER_ERROR, '5xx').outageDetail,
    K2ErrorCode.SERVER_ERROR, 'with no cause to name, fall back to the bare code');
  ok('the degraded log names the transport failure (TLS, DNS), not just the code');
}

// --- auth failures are never served from the file ---
{
  for (const [status, code] of [[401, K2ErrorCode.UNAUTHORIZED], [403, K2ErrorCode.FORBIDDEN],
    [404, K2ErrorCode.NOT_FOUND], [421, K2ErrorCode.HOST_NOT_LICENSED]]) {
    const dir = tmp('auth' + status);
    new K2ConfigStore({ dir }).save('prod', { 'from.file': true }, { app: 'billing' });
    const k2 = fakeK2({ status });
    const base = await k2.start();
    const client = new K2Client({ baseUrl: base, token: 't', app: 'billing', configDir: dir, logger: quiet });
    const err = await rejected(client.getConfiguration('prod'));
    assert.strictEqual(err.code, code, `HTTP ${status} → ${code}`);
    assert.strictEqual(err.isAvailabilityError(), false, `${code} must not be an availability error`);
    assert.ok(/NOT used/.test(err.message), 'the message must say the file was deliberately declined');
    await k2.stop();
  }
  ok('401/403/404/421 map to their codes and never serve the file, and say so');
}

// --- 5xx and transport failures ARE availability errors ---
{
  const k2 = fakeK2({ status: 503 });
  const base = await k2.start();
  const err = await rejected(new K2Client({ baseUrl: base, token: 't', configDir: tmp('5xx'), logger: quiet })
    .getConfiguration('prod'));
  assert.strictEqual(err.code, K2ErrorCode.SERVER_ERROR);
  assert.strictEqual(err.isAvailabilityError(), true);
  await k2.stop();

  const dead = await rejected(new K2Client({ baseUrl: 'http://127.0.0.1:1', token: 't', configDir: tmp('dead'), logger: quiet })
    .getConfiguration('prod'));
  assert.strictEqual(dead.code, K2ErrorCode.UNREACHABLE);
  assert.ok(dead.message.includes('has no configuration'), 'no file + unreachable states the consequence');
  ok('5xx → K2_SERVER_ERROR, dead host → K2_UNREACHABLE, both availability errors');
}

// --- missing env raises K2_MISSING_ENV ---
{
  const client = new K2Client({ baseUrl: 'http://127.0.0.1:1', token: 't', offlineCache: false, logger: quiet });
  const err = await rejected(client.getConfiguration());
  assert.strictEqual(err.code, K2ErrorCode.MISSING_ENV);
  ok('no environment anywhere raises K2_MISSING_ENV');
}

// --- hot reload: SSE event → refetch → file rewritten → handler called ---
{
  const dir = tmp('watch');
  const k2 = fakeK2({ properties: { 'pool.size': 10 } });
  const base = await k2.start();
  const client = new K2Client({ baseUrl: base, token: 't', app: 'billing', configDir: dir, logger: quiet });

  await client.getConfiguration('prod');
  const updates = [];
  const unsubscribe = client.watch('prod', (cfg) => updates.push(cfg));

  // wait for the stream to be established
  for (let i = 0; i < 50 && k2.openStreams === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(k2.openStreams, 1, 'watch() opens exactly one stream');

  k2.setProperties({ 'pool.size': 25 });
  k2.push({ applicationId: 'x', environment: 'prod', changedProperties: ['pool.size'], action: 'UPDATE' });

  for (let i = 0; i < 100 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(updates.length, 1, 'the handler fires once per event');
  assert.strictEqual(updates[0].getNumber('pool.size'), 25, 'the SDK re-fetched /current');

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'k2config-prod.json'), 'utf8'));
  assert.strictEqual(onDisk.properties['pool.size'], 25, 'the file is rewritten on push');
  ok('SSE config.changed → re-fetch → handler called → offline file rewritten');

  unsubscribe();
  await new Promise((r) => setTimeout(r, 50));
  await k2.stop();
}

// --- the app still boots when the stream is blocked ---
{
  const dir = tmp('nostream');
  // A server with no /stream route at all — the pre-SSE server case.
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/stream')) { res.writeHead(404); return res.end(); }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ environment: 'prod', properties: { a: 1 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const lines = [];
  const client = new K2Client({
    baseUrl: base, token: 't', configDir: dir, cacheTtlMs: 50, logger: (l) => lines.push(l),
  });
  const cfg = await client.getConfiguration('prod');
  assert.strictEqual(cfg.getNumber('a'), 1, 'the read still works');
  const unsubscribe = client.watch('prod', () => {});
  for (let i = 0; i < 50 && !lines.some((l) => /falling back to polling/.test(l)); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(lines.some((l) => /falling back to polling/.test(l)),
    'an unavailable stream must degrade to polling, once, at INFO — never fail the app');
  unsubscribe();
  await new Promise((r) => server.close(r));
  ok('a blocked/absent change stream degrades to polling instead of failing');
}

// --- offline=true never opens a stream ---
{
  const dir = tmp('offlinewatch');
  new K2ConfigStore({ dir }).save('dev', { a: 1 }, { app: 'billing' });
  const client = new K2Client({ offline: true, configDir: dir, logger: quiet });
  const unsubscribe = client.watch('dev', () => { throw new Error('must not fire'); });
  await new Promise((r) => setTimeout(r, 50));
  unsubscribe();
  ok('offline=true does not subscribe — there is no server to subscribe to');
}

// --- startup logging is never silent ---
{
  const dir = tmp('logging');
  const k2 = fakeK2({ properties: { a: 1, b: 2 } });
  const base = await k2.start();
  const lines = [];
  await new K2Client({
    baseUrl: base, token: 't', app: 'billing', configDir: dir, logger: (l) => lines.push(l),
  }).getConfiguration('prod');
  const startup = lines.find((l) => l.startsWith('K2: loaded'));
  assert.ok(startup, 'one INFO line at startup');
  assert.ok(startup.includes("2 keys"), 'it states how many keys');
  assert.ok(startup.includes("app 'billing'") && startup.includes("env 'prod'"), 'and the coordinates');
  assert.ok(startup.includes('hot reload:'), 'and whether hot reload is on');
  assert.ok(!startup.includes('t'.repeat(1)) || !startup.includes('Bearer'), 'never logs the token');
  await k2.stop();
  ok('one INFO line at startup naming keys, app, env, file and hot-reload state');
}

// --- K2Configuration typed accessors ---
{
  const cfg = K2Configuration.fromResponse({
    environment: 'prod',
    properties: { name: 'svc', debug: 'true', max: '50' },
  });
  assert.strictEqual(cfg.getString('name'), 'svc');
  assert.strictEqual(cfg.getBoolean('debug'), true);
  assert.strictEqual(cfg.getNumber('max'), 50);
  assert.strictEqual(cfg.getString('missing', 'def'), 'def');
  ok('K2Configuration typed accessors + fallbacks');
}

// --- org-scoped app-segment path + K2_TOKEN_ENC ---
{
  const dir = tmp('paths');
  const k2 = fakeK2();
  const base = await k2.start();

  const orgClient = new K2Client({ baseUrl: base, token: 't', app: 'billing', configDir: dir, logger: quiet });
  await orgClient.getConfiguration('prod');
  assert.strictEqual(k2.lastPath, '/api/config/token/billing/prod/current', 'K2_APP adds the app segment');
  ok('org-scoped token uses the /{app}/{env} path');

  const encClient = new K2Client({
    baseUrl: base, configDir: dir, logger: quiet,
    tokenEnc: 'Y2lwaGVy', tokenDecryptor: async () => 'tok_decrypted.secret',
  });
  await encClient.getConfiguration('prod');
  assert.strictEqual(k2.lastAuth, 'Bearer tok_decrypted.secret', 'K2_TOKEN_ENC is decrypted and used');
  ok('K2_TOKEN_ENC is decrypted at first use');

  await k2.stop();
}

// --- STS signer: SigV4 envelope shape + client POST path ---
{
  const signed = signGetCallerIdentity('us-east-1',
    { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', sessionToken: 'sess' },
    new Date('2026-07-05T00:00:00.000Z'));
  assert.strictEqual(signed.url, 'https://sts.us-east-1.amazonaws.com/');
  assert.strictEqual(signed.body, 'Action=GetCallerIdentity&Version=2011-06-15');
  const auth = signed.headers.Authorization[0];
  assert.ok(auth.startsWith('AWS4-HMAC-SHA256 '), 'SigV4 algorithm');
  assert.ok(auth.includes('Credential=AKIAEXAMPLE/20260705/us-east-1/sts/aws4_request'), 'credential scope');
  assert.ok(auth.includes('SignedHeaders=content-type;host;x-amz-date;x-amz-security-token'), 'signed headers incl session');
  assert.strictEqual(signed.headers['X-Amz-Security-Token'][0], 'sess', 'session token forwarded');
  ok('STS SigV4 signer produces a well-formed GetCallerIdentity envelope');

  let stsPath = null; let stsBody = null;
  const server = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      stsPath = req.url; stsBody = buf;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ organization: 'acme', application: 'billing', environment: 'prod', properties: { db: 'x' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tmp('sts');
  const stsClient = new K2Client({
    baseUrl: base, app: 'billing', configDir: dir, logger: quiet,
    stsSigner: async () => ({ url: 'https://sts.us-east-1.amazonaws.com/', headers: { Authorization: ['x'] }, body: 'Action=GetCallerIdentity&Version=2011-06-15' }),
  });
  const cfg = await stsClient.getConfiguration('prod');
  assert.strictEqual(cfg.getString('db'), 'x');
  assert.strictEqual(stsPath, '/api/config/sts/billing/prod/current', 'STS uses the app-named path');
  assert.ok(stsBody.includes('GetCallerIdentity'), 'signed envelope is posted');
  // Unlike K2C1 (whose keys were token-derived), the plaintext file works for STS too.
  assert.ok(fs.existsSync(path.join(dir, 'k2config-prod.json')), 'STS reads now get an offline file');
  ok('STS mode posts the signed envelope and now also gets an offline file');

  const noApp = await new K2Client({
    baseUrl: base, configDir: dir, logger: quiet,
    stsSigner: async () => ({ url: '', headers: {}, body: '' }),
  }).getConfiguration('prod').then(() => null, (e) => e);
  assert.ok(/K2_APP/.test(noApp.message), 'STS requires K2_APP');
  ok('STS without an app fails fast');

  await new Promise((r) => server.close(r));
}

// --- STS hot reload: the stream is POSTed to the sts path with its own fresh envelope ---
// Before /api/config/sts/**/stream existed the SDK addressed the token path with a null token,
// so every STS client silently degraded to polling.
{
  let streamPath = null; let streamMethod = null; let streamBody = null;
  let signings = 0; let streamRes = null;
  const server = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      if (req.url.endsWith('/stream')) {
        streamPath = req.url; streamMethod = req.method; streamBody = buf;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(': connected\n\n');
        streamRes = res;
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        organization: 'acme', application: 'billing', environment: 'prod',
        properties: { 'pool.size': 25 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = new K2Client({
    baseUrl: base, app: 'billing', configDir: tmp('sts-watch'), logger: quiet,
    stsSigner: async () => {
      signings += 1;
      return {
        url: 'https://sts.us-east-1.amazonaws.com/',
        headers: { Authorization: ['x'] },
        body: 'Action=GetCallerIdentity&Version=2011-06-15',
      };
    },
  });

  const updates = [];
  const unsubscribe = client.watch('prod', (cfg) => updates.push(cfg));
  for (let i = 0; i < 100 && !streamRes; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(streamRes, 'STS watch() never opened a stream');
  assert.strictEqual(streamPath, '/api/config/sts/billing/prod/stream', 'STS uses the sts stream path');
  assert.strictEqual(streamMethod, 'POST', 'the envelope is a body, so the connect must be a POST');
  assert.ok(streamBody.includes('GetCallerIdentity'), 'the connect carries its own signed envelope');

  streamRes.write('event: config.changed\ndata: {"changedProperties":["pool.size"]}\n\n');
  for (let i = 0; i < 100 && updates.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(updates.length, 1, 'pushed event did not reach the handler');
  // One signature for the connect, one for the re-fetch: never reused, which is what keeps a
  // reconnect inside SigV4's freshness window.
  assert.ok(signings >= 2, `expected a fresh envelope per request, got ${signings}`);
  ok('STS hot reload: the change stream is POSTed to the sts path, re-signed per attempt');

  unsubscribe();
  streamRes.end();
  await new Promise((r) => server.close(r));
}

fs.rmSync(tmpDir, { recursive: true, force: true });
process.stdout.write(`\n${passed} checks passed\n`);
