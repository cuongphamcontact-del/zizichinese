// /rest/v1/* → PostgREST. Chỉ chuyển tiếp JWT do CHÍNH máy chủ này ký (role authenticated);
// khoá anon cũ của Supabase hay token lạ đều bị bỏ → PostgREST chạy với role anon. RLS cũ quyết định quyền.
import type { FastifyInstance } from 'fastify';
import proxy from '@fastify/http-proxy';
import { config } from './config.js';
import { verifyToken } from './lib/jwt.js';

export async function restProxyPlugin(app: FastifyInstance) {
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/rest/v1')) return;
    const h = req.headers.authorization || '';
    const t = h.replace(/^Bearer\s+/i, '').trim();
    const c = t ? await verifyToken(t) : null;
    if (!c || c.role !== 'authenticated') delete req.headers.authorization;
    delete req.headers.apikey;
  });
  await app.register(proxy, {
    upstream: config.postgrestUrl,
    prefix: '/rest/v1',
    rewritePrefix: '',
    http2: false,
  });
}
