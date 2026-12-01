// Phục vụ web tĩnh (index.html đã xáo code giữ nguyên) + chèn lớp chuyển hướng Supabase → máy chủ này.
import type { FastifyInstance, FastifyReply } from 'fastify';
import fastifyStatic from '@fastify/static';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { config } from './config.js';

const require = createRequire(import.meta.url);
const SUPABASE_UMD = require.resolve('@supabase/supabase-js/dist/umd/supabase.js');

// pre.js: chạy TRƯỚC mọi script, đổi mọi URL https://<ref>.supabase.co → máy chủ hiện tại
const PRE_JS = `(function(){var RX=/^https:\\/\\/[a-z0-9-]+\\.supabase\\.co/i,O=location.origin;
window.__ZIZI_SELFHOST__=true;
function fix(u){return typeof u==='string'?u.replace(RX,O):u;}
var of=window.fetch&&window.fetch.bind(window);
if(of){window.fetch=function(i,o){try{if(typeof i==='string')i=fix(i);else if(i&&i.url&&RX.test(i.url))i=new Request(fix(i.url),i);}catch(e){}return of(i,o);};}
var xo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=fix(u);return xo.apply(this,arguments);};
})();`;
// post.js: chạy SAU thư viện supabase-js, ép createClient dùng máy chủ hiện tại
const POST_JS = `(function(){var s=window.supabase;if(!s||!s.createClient||s.__zz)return;var c=s.createClient;
s.createClient=function(u,k,o){return c(location.origin,k,o);};s.__zz=true;})();`;
const ADMIN_JS = `(function(){if(String(location.hash).indexOf('quantri')<0){try{history.replaceState(null,'',location.pathname+'#quantri');}catch(e){location.hash='quantri';}}})();`;

const SB_TAG = /<script\s+src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@[^"]+"\s*>\s*<\/script>/i;

export function transformHtml(html: string, opts: { admin?: boolean } = {}): string {
  const head = `<script src="/__selfhost/pre.js"></script>` + (opts.admin ? `<script>${ADMIN_JS}</script>` : '');
  let out = html.replace(/<head([^>]*)>/i, (m) => m + head);
  if (!out.includes('/__selfhost/pre.js')) out = head + out;
  out = out.replace(SB_TAG, `<script src="/__selfhost/supabase.js"></script><script src="/__selfhost/post.js"></script>`);
  return out;
}

async function sendHtml(reply: FastifyReply, file: string, opts: { admin?: boolean } = {}) {
  const html = await readFile(file, 'utf8');
  return reply
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Cache-Control', 'no-cache, no-store, must-revalidate')
    .send(transformHtml(html, opts));
}

export async function webPlugin(app: FastifyInstance) {
  const root = path.resolve(config.webRoot);

  app.get('/__selfhost/pre.js', (_r, reply) => reply.type('application/javascript').header('Cache-Control', 'no-cache').send(PRE_JS));
  app.get('/__selfhost/post.js', (_r, reply) => reply.type('application/javascript').header('Cache-Control', 'no-cache').send(POST_JS));
  app.get('/__selfhost/supabase.js', async (_r, reply) =>
    reply.type('application/javascript').header('Cache-Control', 'public, max-age=86400').send(await readFile(SUPABASE_UMD)));

  // Trang quản trị tại /quantri (tunnel chỉ cần trỏ 1 cổng)
  app.get('/quantri', (_r, reply) => sendHtml(reply, path.join(root, 'index.html'), { admin: true }));
  app.get('/quantri/', (_r, reply) => reply.redirect('/quantri'));

  // Trang HTML: chèn lớp chuyển hướng
  app.get('/', (_r, reply) => sendHtml(reply, path.join(root, 'index.html')));
  app.get('/*', async (req, reply) => {
    const rel = decodeURIComponent((req.params as any)['*'] || '');
    const target = path.resolve(root, rel);
    if (!target.startsWith(root + path.sep) && target !== root) return reply.code(404).send('Not found');
    let file = target;
    try {
      const st = await stat(file);
      if (st.isDirectory()) {
        if (!rel.endsWith('/')) return reply.redirect('/' + rel + '/');
        file = path.join(file, 'index.html');
      }
    } catch { /* không tồn tại → để static báo 404 */ }
    if (file.endsWith('.html')) {
      try { return await sendHtml(reply, file); } catch { return reply.code(404).send('Not found'); }
    }
    return reply.sendFile(path.relative(root, file), root, { maxAge: '1d' });
  });

  await app.register(fastifyStatic, { root, serve: false });
}
