// Tiện ích test auth: Resend giả, khởi động app trong tiến trình, tạo client supabase-js thật.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export type Mail = { from: string; to: string; subject: string; html: string };

export async function startMockResend() {
  const mails: Mail[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try { mails.push(JSON.parse(body)); } catch { /* bỏ qua */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: randomUUID() }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return { mails, url: `http://127.0.0.1:${port}/emails`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Đặt env TRƯỚC khi import config, rồi dựng app và listen cổng ngẫu nhiên. */
export async function startApp(env: Record<string, string> = {}) {
  Object.assign(process.env, { NODE_ENV: 'test', AUTH_RATE_LIMIT: '1000' }, env);
  const { buildApp } = await import('../../src/app.js');
  const { pool } = await import('../../src/lib/db.js');
  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return { app, pool, base: `http://127.0.0.1:${port}` };
}

export async function makeClient(base: string) {
  const { createClient } = await import('@supabase/supabase-js');
  return createClient(base, 'any-anon-key', { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

export const uniqueEmail = (tag = 'u') => `zz-auth-${tag}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;

export async function waitFor<T>(fn: () => T | undefined | null, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

export function parseHash(location: string): URLSearchParams {
  const i = location.indexOf('#');
  return new URLSearchParams(i >= 0 ? location.slice(i + 1) : '');
}
