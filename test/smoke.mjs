import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  OfflineConfigCache, K2Configuration, K2Client, K2ConfigFileSource, K2Error,
  signGetCallerIdentity,
} from '../src/index.js';

let passed = 0;
function ok(name) { passed++; process.stdout.write(`  ✓ ${name}\n`); }

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k2-sdk-test-'));

// --- offline cache round-trip ---
{
  const cache = new OfflineConfigCache({ cacheDir: tmpDir });
  const token = 'k2_live_abc123';
  const props = { 'db.url': 'jdbc:postgresql://db/app', 'feature.x': true, 'pool.size': 10 };
  cache.save('prod', token, props);
  const loaded = cache.load('prod', token);
  assert.deepStrictEqual(loaded, props, 'round-trip must preserve properties');
  ok('offline cache encrypt → decrypt round-trips');

  // file must NOT contain plaintext
  const raw = fs.readFileSync(path.join(tmpDir, 'config-prod.json.enc'));
  assert.ok(!raw.toString('latin1').includes('jdbc:postgresql'), 'ciphertext must not leak plaintext');
  assert.ok(raw.subarray(0, 4).toString('ascii') === 'K2C1', 'file must carry the K2C1 magic');
  ok('snapshot is encrypted at rest (no plaintext, K2C1 framing)');
}

// --- wrong token is refused ---
{
  const cache = new OfflineConfigCache({ cacheDir: tmpDir });
  cache.save('stg', 'k2_live_one', { a: 1 });
  assert.strictEqual(cache.load('stg', 'k2_live_TWO'), null, 'a different token must not read the snapshot');
  ok('rotated/wrong token invalidates the snapshot');
}

// --- TTL expiry is refused ---
{
  const cache = new OfflineConfigCache({ cacheDir: tmpDir, ttlMillis: -1 /* already expired path uses >0 check */ });
  // ttlMillis <= 0 means "never expire"; test real expiry with a 1ms window instead.
  const expiring = new OfflineConfigCache({ cacheDir: tmpDir, ttlMillis: 1 });
  expiring.save('ttl', 'k2_live_x', { a: 1 });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(expiring.load('ttl', 'k2_live_x'), null, 'a snapshot past its TTL must be refused');
  ok('expired snapshot is refused (stale protection)');
}

// --- tamper is refused ---
{
  const cache = new OfflineConfigCache({ cacheDir: tmpDir });
  cache.save('tam', 'k2_live_x', { a: 'secret-value' });
  const file = path.join(tmpDir, 'config-tam.json.enc');
  const raw = fs.readFileSync(file);
  raw[raw.length - 1] ^= 0xff; // flip a byte in the HMAC
  fs.writeFileSync(file, raw);
  assert.strictEqual(cache.load('tam', 'k2_live_x'), null, 'tampered file must fail the integrity check');
  ok('tampered snapshot fails HMAC integrity check');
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

// --- client construction validation ---
{
  assert.throws(() => new K2Client({ token: 't' }), K2Error, 'missing baseUrl must throw');
  const c = new K2Client({ baseUrl: 'http://localhost:8080/', token: 't', env: 'prod' });
  assert.strictEqual(c.baseUrl, 'http://localhost:8080', 'trailing slash stripped');
  // Missing token no longer throws at construction (file source / K2_TOKEN_ENC may satisfy it) —
  // it's enforced at fetch time.
  await assert.rejects(() => new K2Client({ baseUrl: 'http://localhost:1', env: 'prod' }).getConfiguration('prod'),
    /token is required|failed/, 'missing token surfaces at fetch');
  ok('K2Client validates required options');
}

// --- local file source (§3b) ---
{
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k2-cfg-'));
  fs.writeFileSync(path.join(cfgDir, 'test-app.k2.json'), JSON.stringify({
    org: 'acme', app: 'test-app',
    environments: { dev: { 'app.name': 'test11', 'app.status': 4 }, prod: { 'app.name': 'prod-11' } },
  }));

  const fsrc = new K2ConfigFileSource({ dir: cfgDir });
  assert.strictEqual(fsrc.hasFileFor('test-app'), true);
  assert.deepStrictEqual(fsrc.load('acme', 'test-app', 'dev'), { 'app.name': 'test11', 'app.status': 4 });
  assert.strictEqual(fsrc.load('acme', 'test-app', 'staging'), null, 'missing env block → null');
  assert.throws(() => fsrc.load('wrongco', 'test-app', 'dev'), /does not match/, 'org mismatch is loud');
  ok('file source reads per-env block + validates org/app');

  // FILE mode: fully offline, no baseUrl/token
  const fileClient = new K2Client({ source: 'file', org: 'acme', app: 'test-app', configDir: cfgDir });
  const cfg = await fileClient.getConfiguration('dev');
  assert.strictEqual(cfg.getString('app.name'), 'test11');
  assert.strictEqual(cfg.organization, 'acme');
  ok('FILE mode resolves without a server');

  fs.rmSync(cfgDir, { recursive: true, force: true });
}

// --- org-scoped app-segment path (§2b) + K2_TOKEN_ENC ---
{
  let lastPath = null;
  let lastAuth = null;
  const server = http.createServer((req, res) => {
    lastPath = req.url;
    lastAuth = req.headers.authorization;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ organization: 'acme', application: 'billing', environment: 'prod', properties: { k: 'v' } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // app set ⇒ client-named-app contract
  const orgClient = new K2Client({ baseUrl: base, token: 't', app: 'billing', source: 'server' });
  await orgClient.getConfiguration('prod');
  assert.strictEqual(lastPath, '/api/config/token/billing/prod/current', 'K2_APP must add the app segment');
  ok('org-scoped token uses /{app}/{env} path');

  // K2_TOKEN_ENC decrypted via injected decryptor and sent as Bearer
  const encClient = new K2Client({
    baseUrl: base, source: 'server',
    tokenEnc: 'Y2lwaGVy', tokenDecryptor: async () => 'tok_decrypted.secret',
  });
  await encClient.getConfiguration('prod');
  assert.strictEqual(lastAuth, 'Bearer tok_decrypted.secret', 'K2_TOKEN_ENC must be decrypted and used');
  ok('K2_TOKEN_ENC is decrypted at first use');

  await new Promise((r) => server.close(r));
}

// --- STS signer (§1a): SigV4 envelope shape + client POST path ---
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
  assert.ok(Array.isArray(signed.headers['X-Amz-Date']), 'header values are arrays (server wants List<String>)');
  ok('STS SigV4 signer produces a well-formed GetCallerIdentity envelope');

  // Client posts the envelope to /api/config/sts/{app}/{env}/current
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
  const stsClient = new K2Client({
    baseUrl: base, app: 'billing',
    stsSigner: async () => ({ url: 'https://sts.us-east-1.amazonaws.com/', headers: { Authorization: ['x'] }, body: 'Action=GetCallerIdentity&Version=2011-06-15' }),
  });
  const cfg = await stsClient.getConfiguration('prod');
  assert.strictEqual(cfg.getString('db'), 'x');
  assert.strictEqual(stsPath, '/api/config/sts/billing/prod/current', 'STS uses the app-named path');
  assert.ok(stsBody.includes('GetCallerIdentity'), 'signed envelope is posted');
  ok('K2Client STS mode posts the signed envelope to /api/config/sts/{app}/{env}');

  // STS without app fails fast
  await assert.rejects(
    () => new K2Client({ baseUrl: base, sts: false, stsSigner: async () => ({ url: '', headers: {}, body: '' }) }).getConfiguration('prod'),
    /K2_APP/, 'STS requires K2_APP');
  ok('STS without an app fails fast');

  await new Promise((r) => server.close(r));
}

fs.rmSync(tmpDir, { recursive: true, force: true });
process.stdout.write(`\n${passed} checks passed\n`);
