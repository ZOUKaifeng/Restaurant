// Railway's Host/SNI use SITE_ORIGIN. The merchant host travels only in a
// credential-protected header; Sites resolves it against verified DB bindings.
export default {
  async fetch(request, env) {
    let origin;
    try {
      origin = new URL(env.SITE_ORIGIN);
      if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password
        || !/^[a-f0-9]{64}$/.test(env.SITE_PROXY_SECRET ?? '')) throw new Error();
    } catch { return new Response('Website gateway is not configured', { status: 503 }); }
    const incoming = new URL(request.url);
    if (incoming.hostname === origin.hostname) return new Response('Invalid gateway route', { status: 421 });
    if (!['GET', 'HEAD', 'POST'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, POST' } });
    if (incoming.protocol !== 'https:') {
      incoming.protocol = 'https:';
      return Response.redirect(incoming.href, 308);
    }
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      if (name.startsWith('x-tablefolk-') || name.startsWith('x-forwarded-')
        || ['host','forwarded','authorization','cookie','x-real-ip','connection','upgrade','transfer-encoding'].includes(name)) headers.delete(name);
    }
    headers.set('x-tablefolk-host', incoming.hostname);
    headers.set('x-tablefolk-proxy-key', env.SITE_PROXY_SECRET);
    headers.set('x-tablefolk-client-ip', request.headers.get('cf-connecting-ip') ?? '');
    const target = new URL(origin.href);
    target.pathname = incoming.pathname; target.search = incoming.search;
    try {
      const upstream = await fetch(target, { method: request.method, headers,
        body: request.method === 'POST' ? request.body : undefined, redirect: 'manual',
        cf: { cacheTtl: 0, cacheEverything: false } });
      const responseHeaders = new Headers(upstream.headers);
      responseHeaders.set('Cache-Control', 'no-store');
      responseHeaders.delete('set-cookie');
      responseHeaders.delete('x-tablefolk-proxy-key');
      return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
    } catch { return new Response('Website temporarily unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } }); }
  },
};
