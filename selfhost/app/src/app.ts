import Fastify from 'fastify';
import { config } from './config.js';
import { pool } from './lib/db.js';
import { webPlugin } from './web.js';
import { restProxyPlugin } from './rest-proxy.js';
import { authPlugin } from './auth/index.js';
import { functionsPlugin } from './functions/index.js';
import { storagePlugin } from './storage/index.js';

export async function buildApp() {
  const app = Fastify({
    logger: config.isTest ? false : { level: process.env.LOG_LEVEL || 'info' },
    trustProxy: true,            // tunnel phía trước lo HTTPS, gửi X-Forwarded-*
    bodyLimit: 25 * 1024 * 1024,
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    return payload;
  });

  app.get('/api/health', async () => {
    let db = false;
    try { await pool.query('select 1'); db = true; } catch { /* db chết */ }
    return { ok: db, db };
  });

  await app.register(restProxyPlugin);
  await app.register(authPlugin);
  await app.register(functionsPlugin);
  await app.register(storagePlugin);
  await app.register(webPlugin);
  return app;
}
