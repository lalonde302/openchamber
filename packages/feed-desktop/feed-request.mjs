/**
 * The renderer asks for a feed path; main decides which server it belongs to,
 * attaches the client token, and returns the wire answer. Only `/api/feed/*`
 * GET/POST is forwarded, and a policy change takes effect on every call.
 */

const FEED_ROOT = '/api/feed/';
const ALLOWED_METHODS = new Set(['GET', 'POST']);
const CARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const REQUEST_TIMEOUT_MS = 30_000;
const JSON_TYPE = 'application/json; charset=utf-8';

const parseFeedPath = (path) => {
  try {
    const parsed = new URL(String(path ?? ''), 'http://feed.invalid');
    if (parsed.origin !== 'http://feed.invalid') return null;
    if (!parsed.pathname.startsWith(FEED_ROOT) || parsed.pathname.includes('..')) return null;
    return { pathname: parsed.pathname, search: parsed.search };
  } catch {
    return null;
  }
};

const targetUrl = (serverUrl, parsed) => {
  const target = new URL(parsed.pathname + parsed.search, serverUrl);
  return target.origin === new URL(serverUrl).origin ? target.toString() : null;
};

const jsonResult = (status, body) => ({ status, body: JSON.stringify(body), contentType: JSON_TYPE });

export const createFeedRequester = ({ getActive, gate, fetchImpl = fetch } = {}) => {
  const request = async (path, method = 'GET', body = '') => {
    const parsed = parseFeedPath(path);
    if (!parsed || !ALLOWED_METHODS.has(method)) return jsonResult(400, { error: 'unsupported feed request' });

    const active = getActive();
    if (!active) return jsonResult(401, { error: 'not connected' });
    if (!gate.allow(active.server.url).allowed) return jsonResult(403, { error: 'feed server is not allowed' });

    const url = targetUrl(active.server.url, parsed);
    if (url === null) return jsonResult(400, { error: 'unsupported feed request' });

    const headers = { Accept: 'application/json', Authorization: `Bearer ${active.token}` };
    const init = { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
    if (body.length > 0) {
      headers['Content-Type'] = 'application/json';
      init.body = body;
    }

    try {
      const response = await fetchImpl(url, init);
      return {
        status: response.status,
        body: await response.text(),
        contentType: response.headers.get('content-type') ?? JSON_TYPE,
      };
    } catch {
      return jsonResult(502, { error: 'feed server unreachable' });
    }
  };
  return { request };
};

/**
 * Read one card asset through the paired server. `kind` selects the existing
 * image route or a recording's video/poster route; `range` is forwarded so the
 * renderer can seek without this process holding the whole file in memory.
 * The timeout bounds the wait for response headers, not the body stream.
 */
export const createFeedMediaReader = ({ getActive, gate, fetchImpl = fetch } = {}) => async (cardId, { kind = 'image', range = '' } = {}) => {
  const id = String(cardId ?? '');
  const suffix = kind === 'image' ? '/media/file' : `/media/${kind}`;
  if (!CARD_ID_PATTERN.test(id) || !['image', 'video', 'poster'].includes(kind)) return null;

  const active = getActive();
  if (!active || !gate.allow(active.server.url).allowed) return null;

  const url = `${active.server.url}${FEED_ROOT}cards/${id}${suffix}`;
  const headers = {
    Authorization: `Bearer ${active.token}`,
    Accept: kind === 'video' ? 'video/*' : 'image/*',
  };
  if (range) headers.Range = range;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) return null;
    return {
      status: response.status,
      body: response.body,
      headers: {
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
        contentLength: response.headers.get('content-length') ?? '',
        contentRange: response.headers.get('content-range') ?? '',
        acceptRanges: response.headers.get('accept-ranges') ?? '',
        etag: response.headers.get('etag') ?? '',
        lastModified: response.headers.get('last-modified') ?? '',
      },
    };
  } catch {
    clearTimeout(timer);
    return null;
  }
};
