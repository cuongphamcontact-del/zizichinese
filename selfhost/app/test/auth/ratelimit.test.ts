// Giới hạn tần suất login/signup/recover theo IP (AUTH_RATE_LIMIT=3/phút trong test này).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, uniqueEmail } from './helpers.js';

let ctx: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { ctx = await startApp({ AUTH_RATE_LIMIT: '3', RESEND_API_KEY: '' }); });
afterAll(async () => { await ctx.app.close(); await ctx.pool.end(); });

const post = (path: string, body: unknown, ip: string) => fetch(`${ctx.base}/auth/v1/${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify(body) });

describe('rate limit', () => {
  it('login: quá 3 lần/phút/IP → 429; IP khác vẫn được', async () => {
    const ip = '10.9.8.1';
    for (let i = 0; i < 3; i++) expect((await post('token?grant_type=password', { email: uniqueEmail('rl'), password: 'x' }, ip)).status).toBe(400);
    const r = await post('token?grant_type=password', { email: uniqueEmail('rl'), password: 'x' }, ip);
    expect(r.status).toBe(429);
    expect((await r.json()).code).toBe('over_request_rate_limit');
    expect((await post('token?grant_type=password', { email: uniqueEmail('rl'), password: 'x' }, '10.9.8.2')).status).toBe(400);
  });
  it('recover và signup cũng bị giới hạn', async () => {
    const ip = '10.9.8.3';
    for (let i = 0; i < 3; i++) expect((await post('recover', { email: uniqueEmail('rr') }, ip)).status).toBe(200);
    expect((await post('recover', { email: uniqueEmail('rr') }, ip)).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await post('signup', { email: 'bad', password: 'x' }, ip)).status).toBe(400);
    expect((await post('signup', { email: 'bad', password: 'x' }, ip)).status).toBe(429);
  });
});
