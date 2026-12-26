/**
 * Server-Sent Events reader for the config change stream
 * (`/api/config/token/**{/stream}` and `/api/config/sts/**{/stream}`,
 * OFFLINE_AND_HOTRELOAD_DESIGN.md §4).
 *
 * SSE over plain `fetch` rather than a STOMP/WebSocket client: `WebSocket` is not in the
 * Node 18 baseline, so a WS client would cost `@keykosh/sdk` its "zero runtime dependencies"
 * positioning. SSE needs nothing, works through ALBs and proxies, and auto-reconnect is part
 * of the protocol.
 *
 * The stream carries a signal, not values — the caller re-fetches `/current` on each event.
 * A reconnect therefore self-heals a client that missed events while disconnected.
 */

import { safeFetch } from './http.js';

const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/**
 * Open the stream and keep it open, reconnecting with jittered exponential backoff.
 *
 * The request is built per connection attempt rather than once. A bearer token barely needs
 * that, but an STS envelope does: a SigV4 signature is minutes-fresh, so every reconnect must
 * carry a newly signed one.
 *
 * @param {object} opts
 * @param {string} opts.url                      full stream URL
 * @param {() => Promise<object>} opts.init      resolves the fetch init (method/headers/body)
 *                                               per connection attempt
 * @param {(event: object) => void} opts.onEvent called on each `config.changed`
 * @param {(why: string) => void} opts.onUnavailable  called once when the stream is unusable
 *                                               (old server, proxy strips SSE, auth refused)
 * @param {(delayMs: number) => void} [opts.onRetry]
 * @param {() => boolean} opts.isStopped
 * @returns {() => void} stop
 */
export function openConfigStream({ url, init, onEvent, onUnavailable, onRetry, isStopped }) {
  let controller;
  let stopped = false;
  let attempt = 0;
  let everConnected = false;

  const stop = () => {
    stopped = true;
    try { controller?.abort(); } catch { /* already closed */ }
  };

  (async () => {
    while (!stopped && !isStopped()) {
      controller = new AbortController();
      let resp;
      try {
        // Built per attempt: resolves the credential (tokenEnc decryption can hit KMS, an STS
        // envelope must be freshly signed) and yields the method/headers/body that carry it.
        resp = await safeFetch(url, { ...(await init()), signal: controller.signal });
      } catch (e) {
        if (stopped || isStopped()) return;
        // Transport or signing failure. If we never got a stream at all, the caller should stop
        // waiting for push and start polling; otherwise this is an ordinary drop — reconnect.
        if (!everConnected) return onUnavailable(e.message);
        attempt = await backoff(attempt, onRetry);
        continue;
      }

      if (!resp.ok || !resp.body) {
        // 401/403 here means the token cannot stream; 404 means the server predates /stream.
        // Either way push is not available — never fail the app over it.
        if (!everConnected) return onUnavailable(`HTTP ${resp.status}`);
        attempt = await backoff(attempt, onRetry);
        continue;
      }

      everConnected = true;
      attempt = 0;
      try {
        await readEvents(resp.body, onEvent, () => stopped || isStopped());
      } catch { /* drop; reconnect below */ }
      if (stopped || isStopped()) return;
      attempt = await backoff(attempt, onRetry);
    }
  })();

  return stop;
}

/** Consume the `text/event-stream` framing, dispatching each complete `config.changed` event. */
async function readEvents(body, onEvent, isDone) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (!isDone()) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Events are separated by a blank line; `: ping` comment heartbeats parse to nothing.
    let split;
    while ((split = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      const parsed = parseEvent(raw);
      if (parsed && parsed.event === 'config.changed') onEvent(parsed.data);
    }
  }
  try { await reader.cancel(); } catch { /* already closed */ }
}

function parseEvent(raw) {
  let event = 'message';
  const dataLines = [];
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue; // heartbeat comment
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (!dataLines.length) return { event, data: undefined };
  try {
    return { event, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return { event, data: dataLines.join('\n') };
  }
}

/** Jittered exponential backoff, 1s → 30s. Returns the next attempt counter. */
async function backoff(attempt, onRetry) {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
  const delay = base / 2 + Math.random() * (base / 2);
  onRetry?.(delay);
  await new Promise((r) => {
    const t = setTimeout(r, delay);
    if (typeof t.unref === 'function') t.unref();
  });
  return attempt + 1;
}
