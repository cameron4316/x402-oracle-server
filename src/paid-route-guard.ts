// A paid handler may run only for the exact method and path the payment gate is configured for.
//
// Why this exists: the gate (x402 middleware) and the router (hono) each decide for themselves what
// a request is. Wherever they disagree, a request can reach a paid handler without having been
// gated. The router answers a HEAD request with the GET handler; the gate, at the version this
// server pins, does not treat HEAD as GET, so `HEAD /reliability?target=...` ran the paid check
// unpaid (no body came back, but the target was probed and enrolled). An earlier router bug did the
// same through unusual spellings of the path.
//
// So the handlers do not rely on that agreement. They compare the request as it arrived, the raw
// method and the raw path with nothing decoded or normalised, with the one route they serve, and
// refuse anything else before doing any work.

/** The path of a request URL exactly as sent: no decoding, no dot-segment or slash clean-up. */
export function rawPath(url: string): string {
  const scheme = url.indexOf('://');
  const start = scheme === -1 ? (url.startsWith('/') ? 0 : -1) : url.indexOf('/', scheme + 3);
  if (start === -1) return '/';
  const rest = url.slice(start);
  const end = rest.search(/[?#]/);
  return end === -1 ? rest : rest.slice(0, end);
}

/** True only for the exact request a paid route is declared for. */
export function isExactRoute(method: string, url: string, expectMethod: 'GET' | 'POST', expectPath: string): boolean {
  return method === expectMethod && rawPath(url) === expectPath;
}
