// "Supabase giả" cho kiểm thử migrate: Postgres riêng (docker) + máy chủ Storage REST nhỏ (node http).
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import bcrypt from 'bcryptjs';

export const REF_URL = 'https://xchteoujpstqistejips.supabase.co';
const REPO = path.resolve(__dirname, '../../../..');

export function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
export function dockerRm(name: string) { try { docker('rm', '-f', '-v', name); } catch { /* chưa có */ } }

export async function waitPg(url: string, check: string, timeoutMs = 120_000) {
  const t0 = Date.now();
  let last: unknown;
  while (Date.now() - t0 < timeoutMs) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      const r = await c.query(check);
      await c.end();
      if (r.rows[0] && Object.values(r.rows[0])[0]) return;
    } catch (e) { last = e; await c.end().catch(() => {}); }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Postgres không sẵn sàng: ${url} (${String(last)})`);
}

// ---------- file giả trong Storage ----------
export type FakeFile = { bytes: Buffer; mime: string; listed: boolean; inDb: boolean };
export function makeFiles(): Record<string, Record<string, FakeFile>> {
  const f = (n: number, mime: string, listed = true, inDb = true): FakeFile => ({ bytes: randomBytes(n), mime, listed, inDb });
  return {
    covers: {
      'x.jpg': f(3000, 'image/jpeg'),
      'folder a/b.png': f(1500, 'image/png'),
      'product-123.png': f(800, 'image/png'),
      'nested/deep/c.webp': f(1200, 'image/webp', true, false),   // chỉ thấy qua REST
    },
    materials: {
      'lessons/l1/bai1.pdf': f(5000, 'application/pdf'),
      'lessons/l2/bai2.pdf': f(4000, 'application/pdf'),
      'hidden/legacy.pdf': f(900, 'application/pdf', false, false), // không liệt kê, chỉ có link trong DB
    },
  };
}
export const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export function startStorageServer(files: Record<string, Record<string, FakeFile>>, serviceKey: string, buckets: { id: string; public: boolean }[]) {
  const stats = { downloads: 0, lists: 0 };
  const meta = (b: Buffer, mime: string) => ({ eTag: `"${md5(b)}"`, size: b.length, mimetype: mime, cacheControl: 'max-age=3600', lastModified: '2026-01-01T00:00:00.000Z', contentLength: b.length, httpStatusCode: 200 });
  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body as Buffer); };
    if (req.headers.authorization !== `Bearer ${serviceKey}` || req.headers.apikey !== serviceKey) return send(400, { statusCode: '403', error: 'Unauthorized', message: 'bad key' });
    const url = new URL(req.url!, 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (req.method === 'GET' && url.pathname === '/storage/v1/bucket')
      return send(200, buckets.map((b) => ({ id: b.id, name: b.id, owner: '', public: b.public, file_size_limit: b.id === 'covers' ? 5242880 : null, allowed_mime_types: b.id === 'covers' ? ['image/*'] : null, created_at: '2025-01-01T00:00:00Z', updated_at: '2025-01-01T00:00:00Z' })));
    let m = url.pathname.match(/^\/storage\/v1\/object\/list\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      stats.lists++;
      const bucket = decodeURIComponent(m[1]);
      const prefix = String(body.prefix || '').replace(/^\/|\/$/g, '');
      const base = prefix ? prefix + '/' : '';
      const entries = new Map<string, any>();
      for (const [name, f] of Object.entries(files[bucket] || {})) {
        if (!f.listed || !name.startsWith(base)) continue;
        const rest = name.slice(base.length);
        const i = rest.indexOf('/');
        if (i >= 0) entries.set(rest.slice(0, i), { name: rest.slice(0, i), id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null });
        else entries.set(rest, { name: rest, id: '00000000-0000-4000-8000-' + md5(Buffer.from(bucket + '/' + name)).slice(0, 12), updated_at: '2026-01-02T00:00:00Z', created_at: '2026-01-02T00:00:00Z', last_accessed_at: null, metadata: meta(f.bytes, f.mime) });
      }
      const sorted = [...entries.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
      return send(200, sorted.slice(Number(body.offset || 0), Number(body.offset || 0) + Number(body.limit || 100)));
    }
    m = url.pathname.match(/^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/);
    if (req.method === 'GET' && m) {
      const f = files[decodeURIComponent(m[1])]?.[decodeURIComponent(m[2])];
      if (!f) return send(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      stats.downloads++;
      return send(200, f.bytes, f.mime);
    }
    return send(404, { error: 'nope' });
  });
  return new Promise<{ url: string; close: () => Promise<void>; stats: typeof stats }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as any).port;
      resolve({ url: `http://127.0.0.1:${port}`, stats, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

// ---------- nạp schema + dữ liệu giả vào Postgres "Supabase" ----------
export const USERS = 50;
export async function seedSource(url: string, files: Record<string, Record<string, FakeFile>>) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  c.on('error', () => {});
  try { return await seedWith(c, files); } finally { await c.end().catch(() => {}); }
}
async function seedWith(c: pg.Client, files: Record<string, Record<string, FakeFile>>) {
  const sql = (f: string) => readFileSync(f, 'utf8');
  await c.query(sql(path.join(__dirname, 'fixtures/01-supabase-mock.sql')));
  for (const f of ['schema.sql', 'update-2026-10-16-tai-lieu-5000-tu.sql', 'update-2026-10-23-phan-quyen.sql', 'update-2026-10-27-capi.sql',
    'update-2026-10-28-form.sql', 'update-2026-11-20-tieng-trung-kcn.sql']) await c.query(sql(path.join(REPO, 'supabase', f)));
  await c.query(sql(path.join(__dirname, 'fixtures/03-drift.sql')));
  await c.query(`grant all on all tables in schema public to anon, authenticated, service_role`);

  const users: { id: string; email: string; password: string }[] = [];
  for (let i = 0; i < USERS; i++) {
    const id = cryptoUuid();
    const email = `hoc.vien${i}@example.com`;
    const password = `MatKhau-${i}!`;
    users.push({ id, email, password });
    await c.query(`insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, confirmation_token, recovery_token,
        last_sign_in_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, created_at, updated_at, phone, is_sso_user, deleted_at, is_anonymous)
      values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2, $3, now() - interval '30 days', '', '',
        now() - ($4 || ' hours')::interval, '{"provider":"email","providers":["email"]}', $5, false, now() - interval '40 days', now() - interval '1 day',
        $6, false, $7, false)`,
    [id, email, bcrypt.hashSync(password, 4), String(i), JSON.stringify({ full_name: `Học Viên ${i}`, phone: `09${String(i).padStart(8, '0')}` }),
      i % 7 === 0 ? `84${String(900000000 + i)}` : null, i === USERS - 1 ? new Date().toISOString() : null]);
    await c.query(`insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at) values ($1, $2, $3, 'email', now(), now())`,
      [id, id, JSON.stringify({ sub: id, email })]);
  }
  await c.query(`insert into auth.identities (provider_id, user_id, identity_data, provider, created_at) values ('google-sub-123', $1, $2, 'google', now())`,
    [users[1].id, JSON.stringify({ sub: 'google-sub-123', email: users[1].email })]);
  await c.query(`insert into auth.sessions values (gen_random_uuid(), $1, now())`, [users[0].id]);
  await c.query('set session_replication_role = replica');   // bỏ qua protect_profile_role khi đặt quyền
  await c.query(`update profiles set role='admin', perms='["all"]' where id=$1`, [users[0].id]);
  await c.query(`update profiles set role='staff', perms='["orders","students"]' where id=$1`, [users[1].id]);
  await c.query('set session_replication_role = origin');

  const prod = Object.fromEntries((await c.query(`select slug, id from products`)).rows.map((r) => [r.slug, r.id]));
  await c.query(`update products set cover_url=$1, gallery=$2, landing_json=$3 where slug='hsk1'`, [
    `${REF_URL}/storage/v1/object/public/covers/x.jpg`,
    JSON.stringify([`${REF_URL}/storage/v1/object/public/covers/folder%20a/b.png`, 'https://example.com/other.png']),
    JSON.stringify({ hero: { img: `${REF_URL}/storage/v1/object/public/covers/product-123.png` }, doc: `${REF_URL}/storage/v1/object/sign/materials/hidden/legacy.pdf?token=eyJabc.def` }),
  ]);
  await c.query(`insert into products (slug, type, name, price, cover_url, tags) values ('khoa-moi', 'video', 'Khoá mới', 123000, $1, array['moi'])`,
    [`${REF_URL}/storage/v1/render/image/public/covers/nested/deep/c.webp?width=300`]);
  const lessonIds: string[] = [];
  for (let i = 0; i < 5; i++) lessonIds.push((await c.query(`insert into lessons (product_id, sort_order, title, video_id, is_preview) values ($1, $2, $3, $4, $5) returning id`,
    [prod.hsk1, i, `Bài ${i + 1}`, `vid-${i}`, i === 0])).rows[0].id);
  await c.query(`insert into lesson_files (lesson_id, name, file_url, file_type, size_bytes) values ($1, 'Bài 1 PDF', $2, 'pdf', 5000), ($3, 'Bài 2 PDF', $4, 'pdf', 4000)`,
    [lessonIds[0], `${REF_URL}/storage/v1/object/public/materials/lessons/l1/bai1.pdf`, lessonIds[1], `${REF_URL}/storage/v1/object/public/materials/lessons/l2/bai2.pdf`]);
  await c.query(`insert into product_files (product_id, name, file_url) values ($1, 'Excel', 'https://drive.google.com/abc')`, [prod['tai-lieu-5000-tu']]);
  const statuses = ['pending', 'paid', 'partial', 'refunded', 'cancelled', 'review'];
  const orderIds: string[] = [];
  for (let i = 0; i < 30; i++) {
    orderIds.push((await c.query(`insert into orders (code, user_id, customer_name, customer_email, product_id, variant, amount, status, paid_at, sepay_txn_id, items, fbp, zalo_name, want_invoice, invoice_info, utm_source, ref_code, admin_note)
      values ($1,$2,$3,$4,$5,'course',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) returning id`,
    [`ZZ${1000 + i}`, users[i % USERS].id, `Khách ${i}`, users[i % USERS].email, i % 2 ? prod.hsk1 : prod.hsk2, 199000 + i, statuses[i % statuses.length],
      i % 6 === 1 ? new Date().toISOString() : null, i % 6 === 1 ? `TXN${i}` : null, JSON.stringify([{ product_id: prod.hsk1, name: 'HSK1', price: 199000 }]),
      `fb.1.${i}`, `zalo${i}`, i % 5 === 0, i % 5 === 0 ? JSON.stringify({ company: 'Cty A', tax: '0101' }) : null, i % 3 ? 'facebook' : null, `REF${i}`, i % 4 ? '' : 'gọi lại'])).rows[0].id);
  }
  for (let i = 0; i < 20; i++) await c.query(`insert into enrollments (user_id, product_id, order_id, granted_by) values ($1, $2, $3, $4)`,
    [users[i].id, i % 2 ? prod.hsk1 : prod['hoc-5000-tu-online'], orderIds[i], i % 3 ? 'purchase' : 'manual']);
  for (let i = 0; i < 10; i++) await c.query(`insert into lesson_progress (user_id, lesson_id, completed, seconds_watched) values ($1, $2, $3, $4)`, [users[i].id, lessonIds[i % 5], i % 2 === 0, i * 30]);
  for (let i = 1; i <= 60; i++) await c.query(`insert into vocab_words (id, level, idx, word, pinyin, meaning, is_preview) overriding system value values ($1, 'HSK1', $2, $3, $4, $5, $6)`,
    [1000 + i, i, `字${i}`, `zi${i}`, `nghĩa ${i}`, i <= 20]);
  for (let i = 0; i < 5; i++) await c.query(`insert into vocab_progress (user_id, data) values ($1, $2)`, [users[i].id, JSON.stringify({ p: { [String(1000 + i)]: 3 } })]);
  for (const id of ['catalog', 'preview-1', '1', '2']) await c.query(`insert into kcn_lessons (id, sort, is_preview, data) values ($1, $2, $3, $4)`, [id, id.length, id !== '2', JSON.stringify({ title: `KCN ${id}`, lines: ['你好', 'xin chào'] })]);
  await c.query(`update settings set value = jsonb_set(value, '{og_image}', to_jsonb($1::text)) where key='site_meta'`, [`${REF_URL}/storage/v1/object/public/covers/x.jpg`]);
  await c.query(`insert into settings (key, value) values ('other_link', to_jsonb('https://abcdefghijkl.supabase.co/functions/v1/hello'::text)), ('business_info', '{"name":"ZiZi"}')`);
  await c.query(`insert into discounts (code, kind, value, max_uses) values ('GIAM10','percent',10,100), ('TET50K','amount',50000,null), ('HET','percent',5,1)`);
  for (let i = 0; i < 15; i++) await c.query(`insert into webhook_logs (provider, payload, matched_order, note) values ('sepay', $1, $2, $3)`,
    [JSON.stringify({ id: i, content: `ZZ${1000 + i}`, transferAmount: 199000 + i }), i < 10 ? orderIds[i] : null, i < 10 ? 'matched' : 'no match']);
  for (let i = 0; i < 3; i++) await c.query(`insert into shipments (order_id, carrier, tracking_code) values ($1, 'GHN', $2)`, [orderIds[i], `GHN${i}`]);
  for (let i = 0; i < 4; i++) await c.query(`insert into affiliates (id, code, user_id, product_id, rate, meta) overriding system value values ($1, $2, $3, $4, $5, $6)`,
    [500 + i, `AFF${i}`, users[i].id, prod.hsk1, 7.5 + i, JSON.stringify({ avatar: i === 0 ? `${REF_URL}/storage/v1/object/public/covers/product-123.png` : null })]);
  // siêu dữ liệu storage nguồn (cho owner/id); 1 file chỉ có qua REST
  for (const b of ['covers', 'materials']) await c.query(`insert into storage.buckets (id, name, public) values ($1, $1, $2)`, [b, b === 'covers']);
  for (const [b, list] of Object.entries(files)) for (const [name, f] of Object.entries(list)) if (f.inDb)
    await c.query(`insert into storage.objects (bucket_id, name, owner, metadata) values ($1, $2, $3, $4)`,
      [b, name, users[0].id, JSON.stringify({ eTag: `"${md5(f.bytes)}"`, size: f.bytes.length, mimetype: f.mime, cacheControl: 'max-age=3600' })]);
  return { users };
}
function cryptoUuid() { return globalThis.crypto.randomUUID(); }
