// Kiểm thử script chuyển dữ liệu với "Supabase giả": Postgres riêng (docker) + Storage REST giả,
// đích là container mới từ image zizi-db (schema tự host). Không đụng stack đang chạy.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { runMigration, type MigrateOptions, type Report } from '../../scripts/migrate-from-supabase.js';
import { REF_URL, USERS, docker, dockerRm, makeFiles, seedSource, sha256, startStorageServer, waitPg } from './fake-supabase.js';

const SRC_NAME = 'zizi-fake-supabase', TGT_NAME = 'zizi-mig-target';
const SRC_URL = 'postgres://postgres:fakepw@127.0.0.1:55433/postgres';
const TGT_URL = 'postgres://zizi:tgtpw@127.0.0.1:55434/zizi';
const SERVICE_KEY = 'fake-service-role-key';
const files = makeFiles();
const WORK = mkdtempSync(path.join(tmpdir(), 'zizi-migtest-'));
const STORAGE = path.join(WORK, 'storage');
const REPORTS = path.join(WORK, 'reports');
let storageSrv: Awaited<ReturnType<typeof startStorageServer>>;
let users: { id: string; email: string; password: string }[] = [];
const logs: string[] = [];

const opts = (over: Partial<MigrateOptions> = {}): MigrateOptions => ({
  sourceDbUrl: SRC_URL, supabaseUrl: storageSrv.url, publicUrls: [REF_URL], serviceKey: SERVICE_KEY,
  targetDbUrl: TGT_URL, storageRoot: STORAGE, reportDir: REPORTS, dryRun: false, force: false, syncDefinitions: false,
  steps: new Set(['schema', 'db', 'storage', 'rewrite', 'verify']), sourceSsl: 'disable', listPageSize: 2, sampleUsers: 10,
  testLogins: [{ email: 'hoc.vien3@example.com', password: 'MatKhau-3!' }], concurrency: 3, log: (s) => logs.push(s), ...over,
});
async function q(url: string, sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
}
async function counts(url: string) {
  const tables = (await q(url, `select tablename from pg_tables where schemaname='public' order by 1`)).map((r) => r.tablename);
  const out: Record<string, number> = {};
  for (const t of [...tables.map((t) => `public."${t}"`), 'auth.users', 'auth.identities', 'storage.objects', 'storage.buckets'])
    out[t] = Number((await q(url, `select count(*)::int n from ${t}`))[0].n);
  return out;
}
const filesUnder = (d: string): string[] => !existsSync(d) ? [] : readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

beforeAll(async () => {
  dockerRm(SRC_NAME); dockerRm(TGT_NAME);
  docker('run', '-d', '--name', SRC_NAME, '-p', '127.0.0.1:55433:5432', '-e', 'POSTGRES_PASSWORD=fakepw', 'postgres:16-alpine');
  docker('run', '-d', '--name', TGT_NAME, '-p', '127.0.0.1:55434:5432', '-e', 'POSTGRES_DB=zizi', '-e', 'POSTGRES_USER=zizi',
    '-e', 'POSTGRES_PASSWORD=tgtpw', '-e', 'AUTHENTICATOR_PASSWORD=authpw', 'zizi-db');
  await waitPg(SRC_URL, 'select 1');
  await waitPg(TGT_URL, `select to_regclass('public.kcn_lessons') is not null and has_table_privilege('anon', 'public.kcn_lessons', 'select')`);
  storageSrv = await startStorageServer(files, SERVICE_KEY, [{ id: 'covers', public: true }, { id: 'materials', public: false }]);
  ({ users } = await seedSource(SRC_URL, files));
}, 240_000);

afterAll(async () => {
  if (process.env.MIGTEST_LOG) (await import('node:fs')).writeFileSync(process.env.MIGTEST_LOG, logs.join('\n'));
  await storageSrv?.close();
  dockerRm(SRC_NAME); dockerRm(TGT_NAME);
  rmSync(WORK, { recursive: true, force: true });
});

describe('migrate-from-supabase', () => {
  let first: Report;

  it('--dry-run không ghi gì vào DB đích hay kho file', async () => {
    const before = await counts(TGT_URL);
    const cols = await q(TGT_URL, `select column_name from information_schema.columns where table_name='orders' order by 1`);
    const rep = await runMigration(opts({ dryRun: true }));
    expect(rep.errors).toEqual([]);
    expect(rep.ok).toBe(true);
    expect(rep.schema!.diffs.some((d) => d.object === 'orders.utm_source' && d.status === 'missing')).toBe(true);
    expect(rep.schema!.ddlApplied).toBe(0);
    expect(await counts(TGT_URL)).toEqual(before);
    expect(await q(TGT_URL, `select column_name from information_schema.columns where table_name='orders' order by 1`)).toEqual(cols);
    expect(filesUnder(STORAGE)).toEqual([]);
    expect(storageSrv.stats.downloads).toBe(0);
    expect(existsSync(rep.reportFile!)).toBe(true);
  }, 120_000);

  it('chạy thật: thành công, drift được áp, số dòng khớp', async () => {
    first = await runMigration(opts());
    if (!first.ok) console.log(logs.slice(-80).join('\n'));
    expect(first.errors).toEqual([]);
    expect(first.ok).toBe(true);
    expect(first.verify!.ok).toBe(true);

    // drift
    const oc = await q(TGT_URL, `select column_name, is_nullable from information_schema.columns where table_schema='public' and table_name='orders'`);
    expect(oc.find((c) => c.column_name === 'utm_source')).toBeTruthy();
    expect(oc.find((c) => c.column_name === 'ref_code')?.is_nullable).toBe('NO');
    expect((await q(TGT_URL, `select enum_range(null::order_status)::text r`))[0].r).toBe('{pending,paid,partial,refunded,cancelled,review}');
    expect((await q(TGT_URL, `select count(*)::int n from pg_policies where policyname in ('p_aff_admin','p_products_featured_read','materials admin all')`))[0].n).toBe(3);
    expect((await q(TGT_URL, `select count(*)::int n from pg_trigger where tgname='trg_aff_updated'`))[0].n).toBe(1);
    expect((await q(TGT_URL, `select to_regprocedure('public.affiliate_count(uuid)') is not null ok`))[0].ok).toBe(true);
    expect((await q(TGT_URL, `select count(*)::int n from pg_indexes where indexname in ('idx_aff_user','idx_orders_utm')`))[0].n).toBe(2);
    expect((await q(TGT_URL, `select count(*)::int n from pg_constraint where conrelid='public.affiliates'::regclass and contype='f'`))[0].n).toBe(2);

    // số dòng: mọi bảng public + auth.users giống hệt nguồn
    const s = await counts(SRC_URL), t = await counts(TGT_URL);
    for (const k of Object.keys(s).filter((k) => k.startsWith('public.') || k === 'auth.users')) expect(t[k], k).toBe(s[k]);
    expect(t['auth.users']).toBe(USERS);
    expect(t['public."vocab_words"']).toBe(60);
    expect(t['auth.identities']).toBe(USERS + 1);
    // id giữ nguyên (cả cột identity), sequence đã đẩy lên
    expect((await q(TGT_URL, `select min(id)::int a, max(id)::int b from vocab_words`))[0]).toEqual({ a: 1001, b: 1060 });
    const nv = await q(TGT_URL, `insert into vocab_words (level, idx, word) values ('HSK9', 1, 'x') returning id::int`);
    expect(nv[0].id).toBeGreaterThan(1060);
    await q(TGT_URL, `delete from vocab_words where level='HSK9'`);
    expect((await q(TGT_URL, `select nextval(pg_get_serial_sequence('public.affiliates','id'))::int v`))[0].v).toBeGreaterThan(503);
    // dòng hạt giống trùng slug đã bị thay bằng dòng nguồn (cùng id)
    const sp = await q(SRC_URL, `select slug, id::text from products order by slug`);
    expect(await q(TGT_URL, `select slug, id::text from products order by slug`)).toEqual(sp);
    expect(first.data!.tables.find((x) => x.table === 'products')!.conflictsDeleted.length).toBeGreaterThan(0);
    // user đã xoá ở Supabase → bị khoá; profile admin/staff giữ nguyên
    expect((await q(TGT_URL, `select banned_until::text b from auth.users where email=$1`, [users[USERS - 1].email]))[0].b).toBe('infinity');
    expect((await q(TGT_URL, `select role from profiles where id=$1`, [users[0].id]))[0].role).toBe('admin');
    expect((await q(TGT_URL, `select role from profiles where id=$1`, [users[1].id]))[0].role).toBe('staff');
    expect((await q(TGT_URL, `select status::text from orders where code='ZZ1002'`))[0].status).toBe('partial');
  }, 180_000);

  it('URL ảnh bìa được viết lại, file nằm trong kho với cùng sha256', async () => {
    const p = (await q(TGT_URL, `select cover_url, gallery, landing_json from products where slug='hsk1'`))[0];
    expect(p.cover_url).toBe('/storage/v1/object/public/covers/x.jpg');
    expect(p.gallery).toEqual(['/storage/v1/object/public/covers/folder%20a/b.png', 'https://example.com/other.png']);
    expect(p.landing_json.doc).toBe('/storage/v1/object/public/materials/hidden/legacy.pdf');
    expect((await q(TGT_URL, `select cover_url from products where slug='khoa-moi'`))[0].cover_url).toBe('/storage/v1/object/public/covers/nested/deep/c.webp');
    const f = path.join(STORAGE, 'covers', 'x.jpg');
    expect(sha256(readFileSync(f))).toBe(sha256(files.covers['x.jpg'].bytes));
    // mọi file nguồn (kể cả file không được liệt kê nhưng có link) đều có trên đĩa + dòng storage.objects
    for (const [b, list] of Object.entries(files)) for (const [name, fk] of Object.entries(list)) {
      expect(readFileSync(path.join(STORAGE, b, ...name.split('/'))).equals(fk.bytes), `${b}/${name}`).toBe(true);
      expect((await q(TGT_URL, `select metadata->>'size' s from storage.objects where bucket_id=$1 and name=$2`, [b, name]))[0]?.s).toBe(String(fk.bytes.length));
    }
    const recs = first.storage!.files;
    expect(recs.find((r) => r.name === 'x.jpg')!.sha256).toBe(sha256(files.covers['x.jpg'].bytes));
    expect((await q(TGT_URL, `select public from storage.buckets where id='materials'`))[0].public).toBe(false);
    expect((await q(TGT_URL, `select owner::text from storage.objects where bucket_id='covers' and name='x.jpg'`))[0].owner).toBe(users[0].id);
    // báo cáo từng ô đã viết lại + cảnh báo URL supabase khác còn sót
    expect(first.rewrite!.cells.some((c) => c.table === 'products' && c.column === 'cover_url')).toBe(true);
    expect(first.rewrite!.cells.some((c) => c.table === 'settings' && c.column === 'value')).toBe(true);
    expect(first.rewrite!.remainingSupabase.some((r) => r.table === 'public.settings' && JSON.stringify(r.pk).includes('other_link'))).toBe(true);
    expect((await q(TGT_URL, `select count(*)::int n from settings where value::text like '%xchteoujpstqistejips%'`))[0].n).toBe(0);
  });

  it('học viên đăng nhập được bằng mật khẩu cũ (hash bcrypt giữ nguyên)', async () => {
    for (const u of [users[3], users[17], users[42]]) {
      const h = (await q(TGT_URL, `select encrypted_password from auth.users where id=$1`, [u.id]))[0].encrypted_password;
      expect(await bcrypt.compare(u.password, h)).toBe(true);
      expect(await bcrypt.compare('sai-mat-khau', h)).toBe(false);
    }
    expect(first.verify!.passwords.identical).toBe(USERS);
    expect(first.verify!.logins).toEqual([{ email: 'hoc.vien3@example.com', ok: true }]);
  });

  it('chạy lần 2: idempotent (không đổi gì, số dòng như cũ)', async () => {
    const before = await counts(TGT_URL);
    const dl = storageSrv.stats.downloads;
    const rep = await runMigration(opts());
    expect(rep.ok).toBe(true);
    expect(rep.schema!.ddlApplied).toBe(0);
    for (const t of rep.data!.tables) { expect(t.inserted, t.table).toBe(0); expect(t.updated, t.table).toBe(0); expect(t.conflictsDeleted.length).toBe(0); }
    expect(rep.data!.sequences).toEqual([]);
    expect(storageSrv.stats.downloads).toBe(dl);
    expect(rep.storage!.buckets.every((b) => b.downloaded === 0)).toBe(true);
    expect(await counts(TGT_URL)).toEqual(before);
  }, 180_000);

  it('CLI --only=verify chạy được, mã thoát 0', async () => {
    const env = { ...process.env, SUPABASE_DB_URL: SRC_URL, SUPABASE_DB_SSL: 'disable', SUPABASE_URL: storageSrv.url, SUPABASE_PUBLIC_URL: REF_URL,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, DATABASE_URL: TGT_URL, STORAGE_ROOT: STORAGE, MIGRATION_REPORT_DIR: REPORTS, MIGRATION_LIST_PAGE: '2' };
    const { stdout } = await promisify(execFile)('npx', ['tsx', 'scripts/migrate-from-supabase.ts', '--only=verify'], { env, cwd: path.resolve(__dirname, '../..') });
    expect(stdout).toContain('KẾT QUẢ: ĐẠT');
  }, 120_000);

  it('schema lệch kiểu cột (không an toàn) → dừng, không ghi gì', async () => {
    await q(SRC_URL, `alter table discounts alter column value type numeric(12,2)`);
    try {
      const before = await counts(TGT_URL);
      const rep = await runMigration(opts({ steps: new Set(['schema', 'db']) }));
      expect(rep.ok).toBe(false);
      expect((rep as any).exitCode).toBe(2);
      expect(rep.schema!.diffs.find((d) => d.object === 'discounts.value')!.status).toBe('type_mismatch');
      expect(await counts(TGT_URL)).toEqual(before);
    } finally {
      await q(SRC_URL, `alter table discounts alter column value type int`);
    }
  }, 60_000);
});
