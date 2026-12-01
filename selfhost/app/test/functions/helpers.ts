// Tiện ích kiểm thử: máy chủ giả Resend + Facebook Graph, đặt biến môi trường trước khi import app.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export type Captured = { path: string; headers: http.IncomingHttpHeaders; body: any };

export async function startMockServer() {
  const emails: Captured[] = [];
  const capi: Captured[] = [];
  const state = { mailStatus: 200 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any = raw;
      try { body = JSON.parse(raw); } catch { /* giữ chuỗi */ }
      const rec = { path: req.url || '', headers: req.headers, body };
      if ((req.url || '').startsWith('/emails')) {
        emails.push(rec);
        res.writeHead(state.mailStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.mailStatus === 200 ? { id: 'mock_' + emails.length } : { message: 'mock error' }));
        return;
      }
      if (/\/v21\.0\/[^/]+\/events/.test(req.url || '')) {
        capi.push(rec);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ events_received: 1, fbtrace_id: 'mock' }));
        return;
      }
      res.writeHead(404); res.end('not found');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  return {
    base, emails, capi, state,
    emailsTo: (to: string) => emails.filter((e) => e.body?.to === to),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Đặt env cho config.ts — PHẢI gọi trước khi import src/*. */
export function setTestEnv(mockBase: string, extra: Record<string, string> = {}) {
  process.env.NODE_ENV = 'test';
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.RESEND_API_URL = `${mockBase}/emails`;
  process.env.MAIL_FROM = 'ZiZi Test <test@example.test>';
  process.env.FB_GRAPH_URL = mockBase;
  process.env.FB_PIXEL_ID = '1234567890';
  process.env.FB_CAPI_TOKEN = 'capi_test_token';
  process.env.SEPAY_WEBHOOK_API_KEY = 'sepay-test-key-' + randomBytes(6).toString('hex');
  process.env.SITE_URL = 'https://zizi.test';
  Object.assign(process.env, extra);
}

export const rnd = (n = 8) => randomBytes(n).toString('hex');
export const testEmail = (tag: string) => `fnt-${tag}-${rnd(5)}@example.test`;
