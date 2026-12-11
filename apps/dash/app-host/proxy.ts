// What runs on Cloudflare while NoosPire lives on the owner's machine: web files from here, /api/* forwarded there.
interface Env { ASSETS: Fetcher; ORIGIN_URL: string; ORIGIN_KEY: string; APP: string }
const offline = () => Response.json({ error: { code: 'origin_offline', message: 'Máy chủ NoosPire đang tắt hoặc mất mạng. Vui lòng thử lại sau. / The NoosPire server is offline. Please try again later.' } },
  { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' } });
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const headers = new Headers(req.headers);
    headers.set('x-noospire-key', env.ORIGIN_KEY);
    headers.set('x-noospire-app', env.APP);
    headers.set('x-noospire-ip', req.headers.get('cf-connecting-ip') ?? '');
    try {
      const r = await fetch(env.ORIGIN_URL + u.pathname + u.search, { method: req.method, headers, body: req.body, redirect: 'manual' });
      if ([502, 504, 521, 522, 523, 525, 526, 530].includes(r.status) && !r.headers.get('content-type')?.includes('json')) return offline();
      return r;
    } catch { return offline(); }
  },
} satisfies ExportedHandler<Env>;
