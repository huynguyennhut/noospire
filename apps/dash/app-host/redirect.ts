// The old addresses in the NoosGuard account: send everything to the new one, keeping path, query and method.
export default {
  fetch(req, env) {
    const u = new URL(req.url);
    return new Response(null, { status: 308, headers: { location: env.TARGET + u.pathname + u.search, 'cache-control': 'no-store' } });
  },
} satisfies ExportedHandler<{ TARGET: string }>;
