// Kiểm thử kho file bằng CHÍNH supabase-js (như front-end) với Postgres thật (RLS thật).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const ROOT = mkdtempSync(path.join(tmpdir(), 'zizi-storage-test-'));
process.env.STORAGE_ROOT = ROOT;

let app: FastifyInstance;
let base: string;
let pool: import('pg').Pool;
let signAccessToken: typeof import('../../src/lib/jwt.js').signAccessToken;
const runId = randomUUID().slice(0, 8);
const PFX = `test-${runId}`;             // mọi object của lượt test nằm dưới covers/test-xxxx/
const admin = { id: randomUUID(), email: `st-admin-${runId}@test.local` };
const student = { id: randomUUID(), email: `st-student-${runId}@test.local` };
let adminSb: SupabaseClient, studentSb: SupabaseClient, anonSb: SupabaseClient;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(2048)]);

const client = (token?: string) => createClient(base, 'old-supabase-anon-key', {
  auth: { persistSession: false, autoRefreshToken: false },
  global: token ? { headers: { Authorization: `Bearer ${token}` } } : {},
});

beforeAll(async () => {
  const { buildApp } = await import('../../src/app.js');
  ({ pool } = await import('../../src/lib/db.js'));
  ({ signAccessToken } = await import('../../src/lib/jwt.js'));
  for (const u of [admin, student]) {
    await pool.query(`insert into auth.users (id, email, encrypted_password, email_confirmed_at) values ($1,$2,'x',now())`, [u.id, u.email]);
    await pool.query(`insert into public.profiles (id, email) values ($1,$2) on conflict (id) do nothing`, [u.id, u.email]);
  }
  // trigger protect_profile_role chặn đổi role khi không phải admin → xoá & tạo lại hồ sơ admin
  await pool.query(`delete from public.profiles where id=$1`, [admin.id]);
  await pool.query(`insert into public.profiles (id, email, role) values ($1,$2,'admin')`, [admin.id, admin.email]);
  app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  adminSb = client((await signAccessToken(admin)).token);
  studentSb = client((await signAccessToken(student)).token);
  anonSb = client();
});

afterAll(async () => {
  await pool?.query(`delete from storage.objects where bucket_id='covers' and name like $1`, [`${PFX}/%`]).catch(() => {});
  await pool?.query(`delete from auth.users where id = any($1::uuid[])`, [[admin.id, student.id]]).catch(() => {});
  await app?.close();
  await pool?.end().catch(() => {});
  rmSync(ROOT, { recursive: true, force: true });
});

describe('storage /storage/v1 (supabase-js)', () => {
  it('admin upload (Blob/FormData, upsert như front-end) → getPublicUrl → fetch trả đúng bytes', async () => {
    const p = `${PFX}/product-1.png`;
    const file = new Blob([PNG], { type: 'image/png' });
    const { data, error } = await adminSb.storage.from('covers').upload(p, file, { upsert: true, contentType: 'image/png' });
    expect(error).toBeNull();
    expect(data?.path).toBe(p);
    expect(data?.fullPath).toBe(`covers/${p}`);
    expect(existsSync(path.join(ROOT, 'covers', PFX, 'product-1.png'))).toBe(true);

    const { data: pub } = adminSb.storage.from('covers').getPublicUrl(p);
    expect(pub.publicUrl).toBe(`${base}/storage/v1/object/public/covers/${p}`);
    const r = await fetch(pub.publicUrl);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('cache-control')).toMatch(/public, max-age=\d+/);
    expect(Buffer.from(await r.arrayBuffer()).equals(PNG)).toBe(true);

    // Range + ETag
    const rr = await fetch(pub.publicUrl, { headers: { Range: 'bytes=0-7' } });
    expect(rr.status).toBe(206);
    expect(Buffer.from(await rr.arrayBuffer()).equals(PNG.subarray(0, 8))).toBe(true);
    const etag = r.headers.get('etag')!;
    const r304 = await fetch(pub.publicUrl, { headers: { 'If-None-Match': etag } });
    expect(r304.status).toBe(304);

    const row = await pool.query(`select owner, metadata from storage.objects where bucket_id='covers' and name=$1`, [p]);
    expect(row.rows[0].owner).toBe(admin.id);
    expect(row.rows[0].metadata).toMatchObject({ size: PNG.length, mimetype: 'image/png' });
  });

  it('upload thô (Buffer + contentType), trùng tên không upsert → 409, upsert → ghi đè', async () => {
    const p = `${PFX}/raw/a.jpg`;
    const b1 = randomBytes(500);
    let res = await adminSb.storage.from('covers').upload(p, b1, { contentType: 'image/jpeg' });
    expect(res.error).toBeNull();
    res = await adminSb.storage.from('covers').upload(p, b1, { contentType: 'image/jpeg' });
    expect(res.error).toBeTruthy();
    expect((res.error as any).statusCode).toBe('409');
    const b2 = randomBytes(700);
    res = await adminSb.storage.from('covers').upload(p, b2, { contentType: 'image/jpeg', upsert: true });
    expect(res.error).toBeNull();
    expect(readFileSync(path.join(ROOT, 'covers', PFX, 'raw', 'a.jpg')).equals(b2)).toBe(true);
    const upd = await adminSb.storage.from('covers').update(p, b1, { contentType: 'image/jpeg' });
    expect(upd.error).toBeNull();
    const dl = await anonSb.storage.from('covers').download(p);
    expect(dl.error).toBeNull();
    expect(Buffer.from(await dl.data!.arrayBuffer()).equals(b1)).toBe(true);
  });

  it('học viên (không phải admin) upload → 403, không ghi file', async () => {
    const p = `${PFX}/student.png`;
    const { error } = await studentSb.storage.from('covers').upload(p, new Blob([PNG], { type: 'image/png' }));
    expect(error).toBeTruthy();
    expect((error as any).statusCode).toBe('403');
    expect(existsSync(path.join(ROOT, 'covers', PFX, 'student.png'))).toBe(false);
  });

  it('khách (khoá anon cũ của Supabase) upload → 403', async () => {
    const { error } = await anonSb.storage.from('covers').upload(`${PFX}/anon.png`, new Blob([PNG], { type: 'image/png' }));
    expect((error as any)?.statusCode).toBe('403');
    expect(existsSync(path.join(ROOT, 'covers', PFX, 'anon.png'))).toBe(false);
  });

  it('chặn sai mimetype ở covers', async () => {
    const { error } = await adminSb.storage.from('covers').upload(`${PFX}/x.html`, new Blob(['<script>1</script>'], { type: 'text/html' }));
    expect((error as any)?.statusCode).toBe('415');
  });

  it('chặn path traversal / NUL / đường dẫn tuyệt đối', async () => {
    const auth = { Authorization: `Bearer ${(await signAccessToken(admin)).token}`, 'Content-Type': 'image/png' };
    for (const evil of ['..%2F..%2Fetc%2Fpasswd', `${PFX}%2F..%2F..%2Fx.png`, '%2Fabs.png', 'a%00b.png', 'a%2F.%2Fb.png']) {
      const r = await fetch(`${base}/storage/v1/object/covers/${evil}`, { method: 'POST', headers: auth, body: PNG });
      expect(r.status, evil).toBe(400);
    }
    const g = await fetch(`${base}/storage/v1/object/public/covers/..%2F..%2Fpackage.json`);
    expect(g.status).toBe(400);
    // supabase-js với '..' (fetch tự chuẩn hoá URL) cũng không thể ghi ra ngoài bucket
    const { error } = await adminSb.storage.from('covers').upload('../../evil.png', new Blob([PNG], { type: 'image/png' }));
    expect(error).toBeTruthy();
    expect(existsSync(path.join(ROOT, '..', 'evil.png'))).toBe(false);
  });

  it('list theo thư mục, signed URL, xoá', async () => {
    await adminSb.storage.from('covers').upload(`${PFX}/dir/sub/c.png`, new Blob([PNG], { type: 'image/png' }));
    const { data: top, error } = await adminSb.storage.from('covers').list(PFX);
    expect(error).toBeNull();
    const names = top!.map((x) => x.name).sort();
    expect(names).toEqual(['dir', 'product-1.png', 'raw']);
    expect(top!.find((x) => x.name === 'dir')!.id).toBeNull();
    const { data: sub } = await anonSb.storage.from('covers').list(`${PFX}/dir/sub`);
    expect(sub!.map((x) => x.name)).toEqual(['c.png']);

    const { data: s, error: se } = await adminSb.storage.from('covers').createSignedUrl(`${PFX}/dir/sub/c.png`, 60);
    expect(se).toBeNull();
    const sr = await fetch(s!.signedUrl);
    expect(sr.status).toBe(200);
    expect(Buffer.from(await sr.arrayBuffer()).equals(PNG)).toBe(true);
    const bad = await fetch(s!.signedUrl.replace(/token=.*/, 'token=abc'));
    expect(bad.status).toBe(400);

    // học viên không xoá được (RLS lọc → 0 dòng), file còn nguyên
    const sd = await studentSb.storage.from('covers').remove([`${PFX}/dir/sub/c.png`]);
    expect(sd.error).toBeNull();
    expect(sd.data).toEqual([]);
    expect(existsSync(path.join(ROOT, 'covers', PFX, 'dir', 'sub', 'c.png'))).toBe(true);

    const del = await adminSb.storage.from('covers').remove([`${PFX}/dir/sub/c.png`, `${PFX}/raw/a.jpg`]);
    expect(del.error).toBeNull();
    expect(del.data!.map((x) => x.name).sort()).toEqual([`${PFX}/dir/sub/c.png`, `${PFX}/raw/a.jpg`]);
    expect(existsSync(path.join(ROOT, 'covers', PFX, 'dir'))).toBe(false);
    const after = await fetch(`${base}/storage/v1/object/public/covers/${PFX}/raw/a.jpg`);
    expect(after.status).toBe(404);
    const { data: top2 } = await adminSb.storage.from('covers').list(PFX);
    expect(top2!.map((x) => x.name)).toEqual(['product-1.png']);
  });

  it('bucket không tồn tại → lỗi; file quá 50MB → 413', async () => {
    const { error } = await adminSb.storage.from('khong-co').upload('a.png', new Blob([PNG], { type: 'image/png' }));
    expect((error as any)?.statusCode).toBe('404');
    const big = Buffer.alloc(50 * 1024 * 1024 + 10);
    const r = await adminSb.storage.from('covers').upload(`${PFX}/big.png`, big, { contentType: 'image/png' });
    expect((r.error as any)?.statusCode).toBe('413');
    expect(existsSync(path.join(ROOT, 'covers', PFX, 'big.png'))).toBe(false);
  });
});
