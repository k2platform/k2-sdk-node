/**
 * `fetch`, following redirects only where the credential may go.
 *
 * Built-in redirect handling strips `Authorization` when the host changes but keeps custom
 * headers, so `X-API-Token` was handed to whatever host a redirect named.
 *
 * Followed: the same scheme, host and port, or http to https on the same host. Anything else is
 * returned to the caller as the 3xx it is.
 */
const MAX_REDIRECTS = 5;

export const isRedirect = (status) => [301, 302, 303, 307, 308].includes(status);

/** @param {string} url @param {object} init @returns {Promise<Response>} */
export async function safeFetch(url, init) {
  let current = url;
  for (let hops = 0; ; hops += 1) {
    const resp = await fetch(current, { ...init, redirect: 'manual' });
    const target = isRedirect(resp.status) ? resolve(current, resp.headers.get('location')) : null;
    if (!target || hops === MAX_REDIRECTS || !mayFollow(new URL(current), target)) return resp;
    await resp.body?.cancel();
    current = target.href;
  }
}

/** @param {URL} from @param {URL} to */
export function mayFollow(from, to) {
  if (from.hostname !== to.hostname) return false;
  if (from.protocol === to.protocol) return from.port === to.port;
  return from.protocol === 'http:' && to.protocol === 'https:';
}

function resolve(base, location) {
  if (!location) return null;
  try {
    return new URL(location, base);
  } catch {
    return null;
  }
}
