/*
 * The transparent API forwarder.
 *
 * The reused UI computes its API base from its own origin, so every API/auth call the UI makes goes
 * to the shell's origin. For those non-asset paths the shell forwards the request to the configured
 * server through the main process's network stack and returns the response verbatim.
 *
 * Transparent means transparent: the request's own headers (including the Authorization bearer the
 * UI attached) are passed through unchanged, and the forwarder adds NO credential of its own. It
 * holds no token; a request that arrives without one is forwarded without one and the server answers
 * with a 401. The Host header is dropped so the network stack sets it for the real target.
 *
 * Every request the renderer makes goes to its own origin, so the shell is the single point that sends
 * them. The one exception is the page's live socket, which a custom scheme cannot carry: it goes to the
 * server's exact socket origin, the only other entry in connect-src (live-socket.ts).
 */

// Headers that must not be copied verbatim to the upstream request.
const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** The slice of Electron's `net` the proxy calls. */
export interface NetFetch {
  fetch(url: string, init: RequestInit): Promise<Response>;
}

function buildTargetUrl(requestUrl: string, serverOrigin: string): string {
  const inUrl = new URL(requestUrl);
  // Preserve path + query exactly; the server owns the routing.
  return serverOrigin.replace(/\/+$/, '') + inUrl.pathname + inUrl.search;
}

/**
 * @param {Request} request      the incoming protocol request
 * @param {string}  serverOrigin e.g. https://vault.example.com
 * @param {{fetch: Function}} netModule Electron's `net` (injectable for tests)
 * @returns {Promise<Response>}
 */
async function proxyRequest(
  request: Request,
  serverOrigin: string,
  netModule: NetFetch,
): Promise<Response> {
  const target = buildTargetUrl(request.url, serverOrigin);

  const headers = new Headers(request.headers);
  for (const h of HOP_BY_HOP) headers.delete(h);

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half'; // required when streaming a request body
  }

  try {
    return await netModule.fetch(target, init);
  } catch {
    // A transport failure is reported as 502 so the UI sees a network error, not a crash. No detail
    // is leaked to the renderer beyond the status.
    return new Response('upstream unreachable', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
}

export { proxyRequest, buildTargetUrl };
