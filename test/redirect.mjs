// A redirect must never carry the SDK token to a host the operator did not configure.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createClient } from '../src/index.js';
import { mayFollow } from '../src/http.js';

const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
});
const client = (s) => createClient({
  baseUrl: `http://127.0.0.1:${s.address().port}`, token: 'SENTINEL', env: 'prod',
  offline: false, offlineCache: false, hotReload: true, logger: () => {},
});

// Reads and streams: no request of any kind reaches the other host.
{
  let otherHits = 0;
  const other = await listen((req, res) => { otherHits += 1; res.writeHead(404).end(); });
  let streamTried;
  const tried = new Promise((r) => { streamTried = r; });
  const k2 = await listen((req, res) => {
    res.writeHead(302, { Location: `http://localhost:${other.address().port}/stolen` }).end();
    if (req.url.endsWith('/stream')) streamTried();
  });
  const c = client(k2);
  await assert.rejects(c.getConfiguration('prod'), (e) => {
    assert.equal(e.code, 'K2_REQUEST_FAILED');
    assert.match(e.message, /redirect/);
    return true;
  });
  const stop = c.watch('prod', () => {});
  await tried;
  await new Promise((r) => { setTimeout(r, 300); }); // long enough for a followed redirect to land
  stop();
  assert.equal(otherHits, 0, 'the token must not reach another host');
  k2.closeAllConnections?.(); k2.close(); other.close();
}

// Same host: still followed, with the credential.
{
  const k2 = await listen((req, res) => {
    if (req.url !== '/moved') return res.writeHead(307, { Location: '/moved' }).end();
    assert.equal(req.headers['x-api-token'], 'SENTINEL');
    return res.writeHead(200, { 'Content-Type': 'application/json' })
      .end('{"environment":"prod","properties":{"a":"b"}}');
  });
  assert.equal((await client(k2).getConfiguration('prod')).getString('a'), 'b');
  k2.closeAllConnections?.(); k2.close();
}

const may = (a, b) => mayFollow(new URL(a), new URL(b));
assert.ok(may('http://k2.acme.com/a', 'https://k2.acme.com/a'));
assert.ok(may('https://k2.acme.com/a', 'https://K2.acme.com:443/b'));
assert.ok(!may('https://k2.acme.com/a', 'http://k2.acme.com/a'));
assert.ok(!may('https://k2.acme.com/a', 'https://k2.acme.com:8443/a'));
assert.ok(!may('https://k2.acme.com/a', 'https://k2.acme.com.evil.test/a'));
assert.ok(!may('https://k2.acme.com/a', 'https://k2.acme.com@evil.test/a'));

console.log('redirect tests passed');
process.exit(0);
