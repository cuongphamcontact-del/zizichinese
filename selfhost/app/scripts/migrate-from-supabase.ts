// =====================================================================
// Chuyển TOÀN BỘ dữ liệu từ Supabase (Postgres + Storage) vào Postgres/volume Docker tự host.
//   docker compose -f docker-compose.yml -f docker-compose.migrate.yml run --rm migrate [--dry-run] [--only=db|storage|rewrite|verify]
// Các bước: (a) so schema public (+ policy storage.objects), áp drift an toàn
//           (b) chép auth.users → auth.identities → mọi bảng public (upsert theo khoá chính, giữ id)
//           (c) tải mọi bucket/object Storage về STORAGE_ROOT/<bucket>/<name>
//           (d) viết lại URL https://<ref>.supabase.co/storage/v1/object/... → /storage/v1/object/public/...
//           (e) kiểm tra: số dòng + nội dung, khoá ngoại, file, hash mật khẩu
// Chạy lại nhiều lần an toàn (idempotent). Mã thoát ≠ 0 nếu kiểm tra thất bại.
// =====================================================================
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chown, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { checkBucket, diskPath, mimeFromName, normalizeKey } from '../src/storage/paths.js';

// ---------------------------------------------------------------- types
export type Step = 'schema' | 'db' | 'storage' | 'rewrite' | 'verify';
export interface MigrateOptions {
  sourceDbUrl?: string;
  supabaseUrl?: string;          // endpoint REST Storage (thường = https://<ref>.supabase.co)
  publicUrls: string[];          // các URL gốc có thể nằm trong dữ liệu (để viết lại)
  serviceKey?: string;
  targetDbUrl: string;
  storageRoot: string;
  reportDir: string;
  dryRun: boolean;
  force: boolean;
  syncDefinitions: boolean;
  steps: Set<Step>;
  sourceSsl: 'no-verify' | 'verify' | 'disable';
  sourceCa?: string;
  listPageSize: number;
  sampleUsers: number;
  testLogins: { email: string; password: string }[];
  concurrency: number;
  rewriteBase?: string;          // tiền tố cho URL đã viết lại (mặc định '' = đường dẫn tương đối /storage/v1/...)
  log: (s: string) => void;
}
type Diff = {
  kind: string; object: string; status: 'missing' | 'different' | 'extra' | 'type_mismatch';
  safe: boolean; detail?: string; ddl?: string[]; phase?: 'pre' | 'post' | 'none'; applied?: boolean; error?: string;
};
type SrcObject = { bucket: string; name: string; id?: string | null; owner?: string | null; metadata?: any; created_at?: string | null; updated_at?: string | null };
type FileRec = { bucket: string; name: string; size: number; sha256: string; status: 'downloaded' | 'skipped' | 'failed' | 'planned'; error?: string; sourceSize?: number };
export interface Report {
  tool: string; startedAt: string; finishedAt?: string; dryRun: boolean; steps: Step[]; ok: boolean;
  errors: string[]; warnings: string[];
  schema?: { diffs: Diff[]; ddlApplied: number; ddlFailed: number; unsafe: number };
  data?: {
    tables: { table: string; sourceRows: number; inserted: number; updated: number; unchanged: number; skippedColumns: string[]; conflictsDeleted: any[]; mode: string; error?: string }[];
    sequences: { sequence: string; from: string | null; to: string }[];
  };
  storage?: { buckets: any[]; files: FileRec[] };
  rewrite?: { cells: { table: string; pk: any; column: string; from: string[]; to: string[]; phase: string }[]; ensured: any[]; remainingSupabase: any[] };
  verify?: {
    ok: boolean; tables: any[]; fk: any[]; storage: any[]; references: any[];
    passwords: { users: number; identical: number; mismatched: string[]; sample: string[] };
    logins: { email: string; ok: boolean; error?: string }[];
  };
  reportFile?: string;
}

class Fatal extends Error { constructor(msg: string, public code = 1) { super(msg); } }

// ---------------------------------------------------------------- helpers
const qi = (s: string) => '"' + String(s).replace(/"/g, '""') + '"';
const qt = (schema: string, t: string) => `${qi(schema)}.${qi(t)}`;
const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
// jsonb_build_object có giới hạn 100 tham số → ghép từng khúc 40 cột
const jsonObj = (cols: string[], alias: string) => cols.length
  ? Array.from({ length: Math.ceil(cols.length / 40) }, (_, i) => `jsonb_build_object(${cols.slice(i * 40, i * 40 + 40).map((c) => `${pg.escapeLiteral(c)}, ${alias}.${qi(c)}`).join(', ')})`).join(' || ')
  : `'{}'::jsonb`;
const escRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function pgClientConfig(url: string, ssl: MigrateOptions['sourceSsl'] | 'none', ca?: string): pg.ClientConfig {
  const u = new URL(url);
  for (const k of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) u.searchParams.delete(k);
  const cfg: pg.ClientConfig = { connectionString: u.toString() };
  if (ssl === 'no-verify') cfg.ssl = { rejectUnauthorized: false };
  else if (ssl === 'verify') cfg.ssl = ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: true };
  return cfg;
}
async function connect(cfg: pg.ClientConfig): Promise<pg.Client> {
  const c = new pg.Client(cfg);
  await c.connect();
  await c.query(`set timezone = 'UTC'`);
  await c.query(`set statement_timeout = 0`).catch(() => {});
  return c;
}

let OWNER: { uid: number; gid: number } | null = null;
async function fixOwner(p: string) {
  if (!OWNER || typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  await chown(p, OWNER.uid, OWNER.gid).catch(() => {});
}
async function mkdirOwned(dir: string, stopAt: string) {
  const missing: string[] = [];
  let d = dir;
  while (d.startsWith(stopAt) && !existsSync(d)) { missing.unshift(d); d = path.dirname(d); }
  await mkdir(dir, { recursive: true });
  for (const m of missing) await fixOwner(m);
}
async function sha256File(f: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(f), new Transform({ transform(ch, _e, cb) { h.update(ch); cb(); } }));
  return h.digest('hex');
}
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.max(1, n) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// ---------------------------------------------------------------- catalog
type Col = { table: string; column: string; num: number; type: string; notnull: boolean; default: string | null; identity: string; generated: string };
type Catalog = {
  tables: Map<string, { rls: boolean; kind: string }>;
  cols: Map<string, Col[]>;
  enums: Map<string, string[]>;
  cons: { table: string; name: string; type: string; def: string }[];
  idx: { table: string; name: string; def: string }[];
  funcs: Map<string, { name: string; args: string; def: string }>;
  policies: Map<string, { schema: string; table: string; name: string; permissive: string; roles: string[]; cmd: string; qual: string | null; check: string | null }>;
  triggers: Map<string, { table: string; name: string; def: string }>;
  views: Map<string, string>;
  fkDeps: { child: string; parent: string }[];
  pks: Map<string, string[]>;
  uniques: Map<string, string[][]>;
};
async function readCatalog(c: pg.Client): Promise<Catalog> {
  const notExt = (col: string) => `not exists (select 1 from pg_depend d where d.objid = ${col} and d.deptype = 'e')`;
  const tables = new Map<string, { rls: boolean; kind: string }>();
  for (const r of (await c.query(`select c.relname, c.relrowsecurity, c.relkind from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition and ${notExt('c.oid')}`)).rows)
    tables.set(r.relname, { rls: r.relrowsecurity, kind: r.relkind });
  const cols = new Map<string, Col[]>();
  for (const r of (await c.query(`select c.relname as table, a.attname as column, a.attnum as num, format_type(a.atttypid, a.atttypmod) as type,
      a.attnotnull as notnull, pg_get_expr(d.adbin, d.adrelid) as default, a.attidentity as identity, a.attgenerated as generated
      from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
      left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
      where n.nspname='public' and c.relkind in ('r','p') and a.attnum>0 and not a.attisdropped order by c.relname, a.attnum`)).rows) {
    if (!tables.has(r.table)) continue;
    if (!cols.has(r.table)) cols.set(r.table, []);
    cols.get(r.table)!.push(r as Col);
  }
  const enums = new Map<string, string[]>();
  for (const r of (await c.query(`select t.typname, array_agg(e.enumlabel::text order by e.enumsortorder) as labels
      from pg_type t join pg_namespace n on n.oid=t.typnamespace join pg_enum e on e.enumtypid=t.oid
      where n.nspname='public' and ${notExt('t.oid')} group by t.typname`)).rows) enums.set(r.typname, r.labels);
  const cons = (await c.query(`select c.relname as table, co.conname as name, co.contype as type, pg_get_constraintdef(co.oid) as def
      from pg_constraint co join pg_class c on c.oid=co.conrelid join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and co.contype in ('p','u','f','c','x')`)).rows.filter((r) => tables.has(r.table));
  const idx = (await c.query(`select t.relname as table, ic.relname as name, pg_get_indexdef(ix.indexrelid) as def
      from pg_index ix join pg_class ic on ic.oid=ix.indexrelid join pg_class t on t.oid=ix.indrelid join pg_namespace n on n.oid=t.relnamespace
      where n.nspname='public' and not exists (select 1 from pg_constraint co where co.conindid=ix.indexrelid)`)).rows.filter((r) => tables.has(r.table));
  const funcs = new Map<string, { name: string; args: string; def: string }>();
  for (const r of (await c.query(`select p.proname as name, pg_get_function_identity_arguments(p.oid) as args, pg_get_functiondef(p.oid) as def
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prokind in ('f','p') and ${notExt('p.oid')}`)).rows)
    funcs.set(`${r.name}(${r.args})`, r);
  const policies: Catalog['policies'] = new Map();
  for (const r of (await c.query(`select schemaname as schema, tablename as table, policyname as name, permissive, roles::text[] as roles, cmd, qual, with_check as check
      from pg_policies where schemaname='public' or (schemaname='storage' and tablename='objects')`)).rows)
    policies.set(`${r.schema}.${r.table}.${r.name}`, r);
  const triggers: Catalog['triggers'] = new Map();
  for (const r of (await c.query(`select c.relname as table, t.tgname as name, pg_get_triggerdef(t.oid) as def from pg_trigger t
      join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and not t.tgisinternal`)).rows)
    triggers.set(`${r.table}.${r.name}`, r);
  const views = new Map<string, string>();
  for (const r of (await c.query(`select c.relname, pg_get_viewdef(c.oid) as def from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='v' and ${notExt('c.oid')}`)).rows) views.set(r.relname, r.def);
  const fkDeps = (await c.query(`select c.relname as child, p.relname as parent from pg_constraint co
      join pg_class c on c.oid=co.conrelid join pg_namespace n on n.oid=c.relnamespace
      join pg_class p on p.oid=co.confrelid join pg_namespace pn on pn.oid=p.relnamespace
      where co.contype='f' and n.nspname='public' and pn.nspname='public'`)).rows;
  const pks = new Map<string, string[]>();
  const uniques = new Map<string, string[][]>();
  for (const r of (await c.query(`select t.relname as table, ix.indisprimary as pk,
        array(select a.attname::text from unnest(ix.indkey) with ordinality k(n, o) join pg_attribute a on a.attrelid=t.oid and a.attnum=k.n order by k.o) as cols,
        ix.indexprs is null and ix.indpred is null as plain
      from pg_index ix join pg_class t on t.oid=ix.indrelid join pg_namespace n on n.oid=t.relnamespace
      where n.nspname='public' and ix.indisunique`)).rows) {
    if (!r.plain) continue;
    if (r.pk) pks.set(r.table, r.cols);
    else { if (!uniques.has(r.table)) uniques.set(r.table, []); uniques.get(r.table)!.push(r.cols); }
  }
  return { tables, cols, enums, cons, idx, funcs, policies, triggers, views, fkDeps, pks, uniques };
}

function colDDL(c: Col, forceNullable = false): string {
  let s = `${qi(c.column)} ${c.type}`;
  if (c.identity === 'a') s += ' generated always as identity';
  else if (c.identity === 'd') s += ' generated by default as identity';
  else if (c.generated === 's') s += ` generated always as (${c.default}) stored`;
  else if (c.default != null) s += ` default ${c.default}`;
  if (c.notnull && !forceNullable && c.identity === '' ) s += ' not null';
  return s;
}
const seqOf = (def: string | null) => def?.match(/nextval\('(.+?)'::regclass\)/)?.[1]?.replace(/''/g, "'") ?? null;

function policyDDL(p: Catalog['policies'] extends Map<string, infer V> ? V : never): string {
  const roles = p.roles.map((r) => (r === 'public' ? 'public' : qi(r))).join(', ');
  return `create policy ${qi(p.name)} on ${qt(p.schema, p.table)} as ${p.permissive.toLowerCase()} for ${p.cmd.toLowerCase()} to ${roles}`
    + (p.qual ? ` using (${p.qual})` : '') + (p.check ? ` with check (${p.check})` : '');
}

// (a) So sánh schema nguồn ↔ đích, sinh DDL cho drift an toàn
export function diffSchema(src: Catalog, tgt: Catalog, syncDefinitions: boolean): Diff[] {
  const out: Diff[] = [];
  // enum
  for (const [name, labels] of src.enums) {
    const tl = tgt.enums.get(name);
    if (!tl) { out.push({ kind: 'enum', object: name, status: 'missing', safe: true, phase: 'pre', ddl: [`create type public.${qi(name)} as enum (${labels.map((l) => pg.escapeLiteral(l)).join(', ')})`] }); continue; }
    const have = [...tl];
    labels.forEach((l, i) => {
      if (have.includes(l)) return;
      const prev = labels.slice(0, i).reverse().find((x) => have.includes(x));
      const pos = prev ? ` after ${pg.escapeLiteral(prev)}` : have.length ? ` before ${pg.escapeLiteral(have[0])}` : '';
      out.push({ kind: 'enum_value', object: `${name}.${l}`, status: 'missing', safe: true, phase: 'pre', ddl: [`alter type public.${qi(name)} add value if not exists ${pg.escapeLiteral(l)}${pos}`] });
      have.splice(prev ? have.indexOf(prev) + 1 : 0, 0, l);
    });
    for (const l of tl) if (!labels.includes(l)) out.push({ kind: 'enum_value', object: `${name}.${l}`, status: 'extra', safe: true, phase: 'none', detail: 'chỉ có ở đích' });
  }
  // bảng + cột
  for (const [t, info] of src.tables) {
    const sc = src.cols.get(t) || [];
    if (!tgt.tables.has(t)) {
      const ddl: string[] = [];
      for (const c of sc) { const s = seqOf(c.default); if (s) ddl.push(`create sequence if not exists ${s}`); }
      ddl.push(`create table if not exists public.${qi(t)} (\n  ${sc.map((c) => colDDL(c)).join(',\n  ')}\n)`);
      for (const c of sc) { const s = seqOf(c.default); if (s) ddl.push(`alter sequence ${s} owned by public.${qi(t)}.${qi(c.column)}`); }
      if (info.rls) ddl.push(`alter table public.${qi(t)} enable row level security`);
      out.push({ kind: 'table', object: t, status: 'missing', safe: true, phase: 'pre', ddl });
      for (const k of src.cons.filter((x) => x.table === t && (x.type === 'p' || x.type === 'u' || x.type === 'c' || x.type === 'x')))
        out.push({ kind: 'constraint', object: `${t}.${k.name}`, status: 'missing', safe: true, phase: 'pre', ddl: [`alter table public.${qi(t)} add constraint ${qi(k.name)} ${k.def}`] });
      continue;
    }
    const tc = tgt.cols.get(t) || [];
    for (const c of sc) {
      const d = tc.find((x) => x.column === c.column);
      const obj = `${t}.${c.column}`;
      if (!d) {
        const deferNN = c.notnull && c.default == null && c.identity === '' && c.generated === '';
        const ddl: string[] = [];
        const s = seqOf(c.default); if (s) ddl.push(`create sequence if not exists ${s}`);
        ddl.push(`alter table public.${qi(t)} add column if not exists ${colDDL(c, deferNN)}`);
        if (s) ddl.push(`alter sequence ${s} owned by public.${qi(t)}.${qi(c.column)}`);
        out.push({ kind: 'column', object: obj, status: 'missing', safe: true, phase: 'pre', ddl, detail: c.type });
        if (deferNN) out.push({ kind: 'column_not_null', object: obj, status: 'missing', safe: true, phase: 'post', ddl: [`alter table public.${qi(t)} alter column ${qi(c.column)} set not null`] });
        continue;
      }
      if (norm(d.type) !== norm(c.type)) {
        out.push({ kind: 'column_type', object: obj, status: 'type_mismatch', safe: false, phase: 'none', detail: `nguồn ${c.type} ≠ đích ${d.type}` });
        continue;
      }
      if (c.generated !== d.generated || (c.identity || '') !== (d.identity || '')) {
        out.push({ kind: 'column_identity', object: obj, status: 'different', safe: true, phase: 'none', detail: `identity/generated nguồn '${c.identity}${c.generated}' ≠ đích '${d.identity}${d.generated}'` });
      } else if (c.generated === '' && c.identity === '' && norm(c.default) !== norm(d.default)) {
        out.push({ kind: 'column_default', object: obj, status: 'different', safe: true, phase: 'pre', detail: `nguồn ${c.default ?? 'null'} ≠ đích ${d.default ?? 'null'}`,
          ddl: [c.default == null ? `alter table public.${qi(t)} alter column ${qi(c.column)} drop default` : `alter table public.${qi(t)} alter column ${qi(c.column)} set default ${c.default}`] });
      }
      if (c.notnull !== d.notnull && c.identity === '' && d.identity === '') {
        out.push(c.notnull
          ? { kind: 'column_not_null', object: obj, status: 'different', safe: true, phase: 'post', ddl: [`alter table public.${qi(t)} alter column ${qi(c.column)} set not null`] }
          : { kind: 'column_nullable', object: obj, status: 'different', safe: true, phase: 'pre', ddl: [`alter table public.${qi(t)} alter column ${qi(c.column)} drop not null`] });
      }
    }
    for (const d of tc) if (!sc.find((x) => x.column === d.column)) {
      const risky = d.notnull && d.default == null && d.identity === '' && d.generated === '';
      out.push({ kind: 'column', object: `${t}.${d.column}`, status: 'extra', safe: !risky, phase: 'none', detail: risky ? 'chỉ có ở đích, NOT NULL không default → dòng mới sẽ lỗi' : 'chỉ có ở đích' });
    }
    if (info.rls && !tgt.tables.get(t)!.rls) out.push({ kind: 'rls', object: t, status: 'missing', safe: true, phase: 'pre', ddl: [`alter table public.${qi(t)} enable row level security`] });
    if (!info.rls && tgt.tables.get(t)!.rls) out.push({ kind: 'rls', object: t, status: 'extra', safe: true, phase: 'none', detail: 'đích bật RLS, nguồn không' });
    // ràng buộc trên bảng đã có
    for (const k of src.cons.filter((x) => x.table === t)) {
      const tk = tgt.cons.find((x) => x.table === t && x.name === k.name);
      if (!tk) {
        const sameDef = tgt.cons.find((x) => x.table === t && norm(x.def) === norm(k.def));
        if (sameDef) continue;   // cùng định nghĩa, khác tên → bỏ qua
        out.push({ kind: 'constraint', object: `${t}.${k.name}`, status: 'missing', safe: true, phase: 'post', ddl: [`alter table public.${qi(t)} add constraint ${qi(k.name)} ${k.def}`] });
      } else if (norm(tk.def) !== norm(k.def)) out.push({ kind: 'constraint', object: `${t}.${k.name}`, status: 'different', safe: true, phase: 'none', detail: `nguồn ${k.def} ≠ đích ${tk.def}` });
    }
  }
  // FK của bảng mới tạo: sau dữ liệu
  for (const t of src.tables.keys()) if (!tgt.tables.has(t))
    for (const k of src.cons.filter((x) => x.table === t && x.type === 'f'))
      out.push({ kind: 'constraint', object: `${t}.${k.name}`, status: 'missing', safe: true, phase: 'post', ddl: [`alter table public.${qi(t)} add constraint ${qi(k.name)} ${k.def}`] });
  for (const t of tgt.tables.keys()) if (!src.tables.has(t)) out.push({ kind: 'table', object: t, status: 'extra', safe: true, phase: 'none', detail: 'chỉ có ở đích' });
  // index
  for (const i of src.idx) {
    const ti = tgt.idx.find((x) => x.name === i.name);
    if (!ti) {
      if (tgt.idx.find((x) => x.table === i.table && norm(x.def.replace(/INDEX \S+ ON/, '')) === norm(i.def.replace(/INDEX \S+ ON/, '')))) continue;
      out.push({ kind: 'index', object: i.name, status: 'missing', safe: true, phase: 'post', ddl: [i.def.replace(/^CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX IF NOT EXISTS ')] });
    } else if (norm(ti.def) !== norm(i.def)) out.push({ kind: 'index', object: i.name, status: 'different', safe: true, phase: 'none', detail: `nguồn ${i.def} ≠ đích ${ti.def}` });
  }
  // hàm
  for (const [k, f] of src.funcs) {
    const tf = tgt.funcs.get(k);
    if (!tf) out.push({ kind: 'function', object: k, status: 'missing', safe: true, phase: 'pre', ddl: [f.def] });
    else if (norm(tf.def) !== norm(f.def))
      out.push({ kind: 'function', object: k, status: 'different', safe: true, phase: syncDefinitions ? 'pre' : 'none', ddl: syncDefinitions ? [f.def] : undefined,
        detail: syncDefinitions ? 'thay bằng bản nguồn (--sync-definitions)' : 'định nghĩa khác (giữ bản đích; dùng --sync-definitions để lấy bản nguồn)' });
  }
  for (const k of tgt.funcs.keys()) if (!src.funcs.has(k)) out.push({ kind: 'function', object: k, status: 'extra', safe: true, phase: 'none', detail: 'chỉ có ở đích' });
  // view
  for (const [v, def] of src.views) {
    if (!tgt.views.has(v)) out.push({ kind: 'view', object: v, status: 'missing', safe: true, phase: 'post', ddl: [`create or replace view public.${qi(v)} as ${def}`] });
    else if (norm(tgt.views.get(v)) !== norm(def)) out.push({ kind: 'view', object: v, status: 'different', safe: true, phase: syncDefinitions ? 'post' : 'none', ddl: syncDefinitions ? [`create or replace view public.${qi(v)} as ${def}`] : undefined });
  }
  // policy (public + storage.objects)
  const pkey = (p: any) => [p.permissive, [...p.roles].sort().join(','), p.cmd, norm(p.qual), norm(p.check)].join('|');
  for (const [k, p] of src.policies) {
    const tp = tgt.policies.get(k);
    if (!tp) out.push({ kind: 'policy', object: k, status: 'missing', safe: true, phase: 'pre', ddl: [policyDDL(p)] });
    else if (pkey(tp) !== pkey(p))
      out.push({ kind: 'policy', object: k, status: 'different', safe: true, phase: syncDefinitions ? 'pre' : 'none',
        ddl: syncDefinitions ? [`drop policy if exists ${qi(p.name)} on ${qt(p.schema, p.table)}`, policyDDL(p)] : undefined,
        detail: `nguồn [${pkey(p)}] ≠ đích [${pkey(tp)}]` });
  }
  for (const k of tgt.policies.keys()) if (!src.policies.has(k)) out.push({ kind: 'policy', object: k, status: 'extra', safe: true, phase: 'none', detail: 'chỉ có ở đích' });
  // trigger
  for (const [k, t] of src.triggers) {
    const tt = tgt.triggers.get(k);
    if (!tt) out.push({ kind: 'trigger', object: k, status: 'missing', safe: true, phase: 'pre', ddl: [t.def] });
    else if (norm(tt.def) !== norm(t.def))
      out.push({ kind: 'trigger', object: k, status: 'different', safe: true, phase: syncDefinitions ? 'pre' : 'none',
        ddl: syncDefinitions ? [`drop trigger if exists ${qi(t.name)} on public.${qi(t.table)}`, t.def] : undefined, detail: `nguồn ${t.def} ≠ đích ${tt.def}` });
  }
  for (const k of tgt.triggers.keys()) if (!src.triggers.has(k)) out.push({ kind: 'trigger', object: k, status: 'extra', safe: true, phase: 'none', detail: 'chỉ có ở đích' });
  return out;
}

const PRE_ORDER = ['enum', 'enum_value', 'table', 'column', 'column_default', 'column_nullable', 'rls', 'function', 'constraint', 'policy', 'trigger'];
async function applyDDL(tgt: pg.Client, diffs: Diff[], phase: 'pre' | 'post', rep: Report, log: (s: string) => void) {
  const list = diffs.filter((d) => d.phase === phase && d.ddl?.length && !d.applied);
  list.sort((a, b) => (PRE_ORDER.indexOf(a.kind) + 1 || 99) - (PRE_ORDER.indexOf(b.kind) + 1 || 99));
  await tgt.query('set check_function_bodies = off');
  // 2 lượt: hàm/policy/trigger có thể phụ thuộc lẫn nhau
  for (let pass = 0; pass < 2; pass++) {
    for (const d of list) {
      if (d.applied) continue;
      try {
        await tgt.query('begin');
        for (const s of d.ddl!) { if (pass === 0) log(`   DDL> ${s.replace(/\s+/g, ' ').slice(0, 300)}`); await tgt.query(s); }
        await tgt.query('commit');
        d.applied = true; d.error = undefined;
      } catch (e: any) {
        await tgt.query('rollback').catch(() => {});
        d.error = e.message;
      }
    }
  }
  await tgt.query('set check_function_bodies = on');
  for (const d of list) {
    if (d.applied) rep.schema!.ddlApplied++;
    else { rep.schema!.ddlFailed++; rep.warnings.push(`DDL không áp được (${d.kind} ${d.object}): ${d.error}`); }
  }
}

// ---------------------------------------------------------------- URL rewrite
export class UrlRewriter {
  rx: RegExp;
  refs = new Map<string, { bucket: string; name: string; urls: Set<string> }>();
  constructor(hosts: string[], private base = '') {
    const alt = [...new Set(hosts.filter(Boolean))].map(escRx).join('|') || 'x^';
    this.rx = new RegExp(`https?://(?:${alt})/storage/v1/(?:object|render/image)/(?:(?:public|sign|authenticated)/)?([A-Za-z0-9][A-Za-z0-9_.-]*)/([^\\s"'<>()?#\\\\]+)(?:\\?[^\\s"'<>()#\\\\]*)?(?:#[^\\s"'<>()\\\\]*)?`, 'g');
  }
  static hostsFrom(urls: (string | undefined)[]): string[] {
    const out: string[] = [];
    for (const u of urls) { if (!u) continue; try { out.push(new URL(u).host); } catch { /* bỏ */ } }
    return out;
  }
  // Trả về chuỗi đã thay + danh sách URL đã thay
  rewrite(text: string): { text: string; from: string[]; to: string[] } {
    const from: string[] = [], to: string[] = [];
    this.rx.lastIndex = 0;
    const out = text.replace(this.rx, (m, bucket: string, rawPath: string) => {
      let name: string;
      try { checkBucket(bucket); name = normalizeKey(rawPath.split('/').map((s) => decodeURIComponent(s)).join('/')); } catch { return m; }
      const rel = `${this.base}/storage/v1/object/public/${bucket}/${rawPath.split('/').filter(Boolean).join('/')}`;
      const k = `${bucket}/${name}`;
      if (!this.refs.has(k)) this.refs.set(k, { bucket, name, urls: new Set() });
      this.refs.get(k)!.urls.add(m);
      from.push(m); to.push(rel);
      return rel;
    });
    return { text: out, from, to };
  }
}
const LOCAL_REF_RX = /\/storage\/v1\/object\/public\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([^\s"'<>()?#\\]+)/g;

// ---------------------------------------------------------------- Storage REST
class StorageApi {
  constructor(private base: string, private key: string) {}
  private h(extra: Record<string, string> = {}) { return { apikey: this.key, Authorization: `Bearer ${this.key}`, ...extra }; }
  async buckets(): Promise<any[]> {
    const r = await fetch(`${this.base}/storage/v1/bucket`, { headers: this.h() });
    if (!r.ok) throw new Error(`GET bucket → ${r.status} ${await r.text().catch(() => '')}`);
    return r.json() as Promise<any[]>;
  }
  async list(bucket: string, prefix: string, limit: number, offset: number): Promise<any[]> {
    const r = await fetch(`${this.base}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      method: 'POST', headers: this.h({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefix, limit, offset, sortBy: { column: 'name', order: 'asc' } }),
    });
    if (!r.ok) throw new Error(`list ${bucket}/${prefix} → ${r.status} ${await r.text().catch(() => '')}`);
    return r.json() as Promise<any[]>;
  }
  async listAll(bucket: string, page: number): Promise<SrcObject[]> {
    const out: SrcObject[] = [];
    const queue = [''];
    const seen = new Set<string>();
    while (queue.length) {
      const prefix = queue.shift()!;
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      for (let offset = 0; ; offset += page) {
        const items = await this.list(bucket, prefix, page, offset);
        for (const e of items) {
          const full = prefix ? `${prefix}/${e.name}` : e.name;
          if (e.id == null && e.metadata == null) queue.push(full);
          else out.push({ bucket, name: full, id: e.id ?? null, metadata: e.metadata ?? null, created_at: e.created_at ?? null, updated_at: e.updated_at ?? null, owner: e.owner ?? null });
        }
        if (items.length < page) break;
      }
    }
    return out;
  }
  async download(bucket: string, name: string): Promise<Response> {
    const p = name.split('/').map(encodeURIComponent).join('/');
    const r = await fetch(`${this.base}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${p}`, { headers: this.h() });
    if (!r.ok || !r.body) throw new Error(`tải ${bucket}/${name} → HTTP ${r.status}`);
    return r;
  }
}

// ---------------------------------------------------------------- main runner
export async function runMigration(o: MigrateOptions): Promise<Report> {
  const log = o.log;
  const rep: Report = { tool: 'migrate-from-supabase', startedAt: new Date().toISOString(), dryRun: o.dryRun, steps: [...o.steps], ok: false, errors: [], warnings: [] };
  const hosts = UrlRewriter.hostsFrom([o.supabaseUrl, ...o.publicUrls]);
  const rw = new UrlRewriter(hosts, o.rewriteBase || '');
  let src: pg.Client | null = null, tgt: pg.Client | null = null;
  const api = o.supabaseUrl && o.serviceKey ? new StorageApi(o.supabaseUrl.replace(/\/$/, ''), o.serviceKey) : null;
  const root = path.resolve(o.storageRoot);
  let srcObjects: SrcObject[] | null = null;
  const fileRecs = new Map<string, FileRec>();

  try {
    const needSrcDb = o.steps.has('schema') || o.steps.has('db') || o.steps.has('verify');
    if (needSrcDb && !o.sourceDbUrl) throw new Fatal('Thiếu SUPABASE_DB_URL', 3);
    if ((o.steps.has('storage') || o.steps.has('rewrite')) && !api) throw new Fatal('Thiếu SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY', 3);
    tgt = await connect({ connectionString: o.targetDbUrl });
    if (o.sourceDbUrl) {
      try { src = await connect(pgClientConfig(o.sourceDbUrl, o.sourceSsl, o.sourceCa)); }
      catch (e: any) { if (needSrcDb) throw new Fatal(`Không kết nối được Supabase Postgres: ${e.message}`, 3); rep.warnings.push(`Không kết nối được Supabase Postgres (bỏ qua phần làm giàu siêu dữ liệu): ${e.message}`); }
    }
    if (!o.dryRun) {
      await mkdir(root, { recursive: true });
      const st = await stat(root);
      OWNER = { uid: st.uid, gid: st.gid };
    }

    // ---------- (a) schema ----------
    let srcCat: Catalog | null = null, tgtCat: Catalog | null = null;
    if (o.steps.has('schema') || o.steps.has('db')) {
      log('\n== (a) So sánh schema public (+ policy storage.objects) ==');
      srcCat = await readCatalog(src!);
      tgtCat = await readCatalog(tgt);
      const diffs = diffSchema(srcCat, tgtCat, o.syncDefinitions);
      rep.schema = { diffs, ddlApplied: 0, ddlFailed: 0, unsafe: diffs.filter((d) => !d.safe).length };
      for (const d of diffs.filter((x) => x.status !== 'extra'))
        log(` - [${d.safe ? d.status : 'KHÔNG AN TOÀN'}] ${d.kind} ${d.object}${d.detail ? ' — ' + d.detail : ''}`);
      const extras = diffs.filter((x) => x.status === 'extra').length;
      if (extras) log(` - (${extras} đối tượng chỉ có ở đích — xem báo cáo JSON)`);
      for (const d of diffs.filter((x) => !x.safe)) rep.warnings.push(`Schema không an toàn: ${d.kind} ${d.object} ${d.detail || ''}`);
      if (rep.schema.unsafe && !o.force)
        throw new Fatal(`Schema lệch KHÔNG an toàn (${rep.schema.unsafe} mục, vd. kiểu cột khác nhau). Sửa tay rồi chạy lại, hoặc thêm --force để bỏ qua.`, 2);
      if (!o.dryRun) {
        await applyDDL(tgt, diffs, 'pre', rep, log);
        tgtCat = await readCatalog(tgt);
      } else for (const d of diffs.filter((x) => x.ddl?.length && x.phase !== 'none')) for (const s of d.ddl!) log(`   (dry-run) DDL> ${s.replace(/\s+/g, ' ').slice(0, 300)}`);
    }

    // ---------- (b) data ----------
    if (o.steps.has('db')) {
      log('\n== (b) Chép dữ liệu auth.users → auth.identities → bảng public ==');
      rep.data = { tables: [], sequences: [] };
      await copyData(src!, tgt, srcCat!, tgtCat!, o, rep, rw);
      if (!o.dryRun && rep.schema) {
        await applyDDL(tgt, rep.schema.diffs, 'post', rep, log);
        await tgt.query(`notify pgrst, 'reload schema'`).catch(() => {});
      }
    }

    // ---------- (c) storage ----------
    if (o.steps.has('storage')) {
      log('\n== (c) Tải file Storage ==');
      const tp = new pg.Pool({ connectionString: o.targetDbUrl, max: Math.max(1, o.concurrency) });
      try { srcObjects = await copyStorage(api!, src, tp, o, rep, root, fileRecs); } finally { await tp.end().catch(() => {}); }
    }

    // ---------- (d) rewrite ----------
    if (o.steps.has('rewrite') || o.steps.has('db')) {
      log('\n== (d) Viết lại URL Supabase trong dữ liệu ==');
      await rewriteUrls(api, tgt, o, rep, rw, root, fileRecs);
    }

    // ---------- (e) verify ----------
    if (o.steps.has('verify') && o.dryRun && (o.steps.has('db') || o.steps.has('storage'))) {
      log('\n== (e) Kiểm tra: bỏ qua khi --dry-run (chưa chép gì). Chạy --only=verify để kiểm tra đích hiện tại ==');
    } else if (o.steps.has('verify')) {
      log('\n== (e) Kiểm tra ==');
      if (!srcObjects && api) { try { srcObjects = (await listSourceObjects(api, src, o)).objects; } catch (e: any) { rep.errors.push(`Không liệt kê được Storage nguồn: ${e.message}`); } }
      await verify(src!, tgt, o, rep, rw, root, srcObjects, fileRecs);
    }
    if (fileRecs.size) { rep.storage = rep.storage || { buckets: [], files: [] }; rep.storage.files = [...fileRecs.values()]; }
    rep.ok = rep.errors.length === 0 && (rep.verify && !o.dryRun ? rep.verify.ok : true);
  } catch (e: any) {
    rep.errors.push(e instanceof Fatal ? e.message : `${e?.message || e}`);
    if (!(e instanceof Fatal)) log(String(e?.stack || e));
    rep.ok = false;
    (rep as any).exitCode = e instanceof Fatal ? e.code : 1;
  } finally {
    await src?.end().catch(() => {});
    await tgt?.end().catch(() => {});
  }
  rep.finishedAt = new Date().toISOString();
  try {
    await mkdir(o.reportDir, { recursive: true });
    await fixOwner(o.reportDir);
    const f = path.join(o.reportDir, `migration-${rep.startedAt.replace(/[:.]/g, '-')}${o.dryRun ? '-dryrun' : ''}.json`);
    await writeFile(f, JSON.stringify(rep, null, 2));
    rep.reportFile = f;
  } catch (e: any) { log(`Không ghi được báo cáo JSON: ${e.message}`); }
  printSummary(rep, log);
  return rep;
}

// ---------------------------------------------------------------- (b) data copy
function topoSort(tables: string[], deps: { child: string; parent: string }[]): string[] {
  const set = new Set(tables);
  const indeg = new Map(tables.map((t) => [t, 0]));
  const edges = new Map<string, string[]>();
  for (const d of deps) {
    if (!set.has(d.child) || !set.has(d.parent) || d.child === d.parent) continue;
    edges.set(d.parent, [...(edges.get(d.parent) || []), d.child]);
    indeg.set(d.child, indeg.get(d.child)! + 1);
  }
  const out: string[] = [];
  const q = tables.filter((t) => indeg.get(t) === 0).sort();
  while (q.length) {
    const t = q.shift()!;
    out.push(t);
    for (const c of edges.get(t) || []) { indeg.set(c, indeg.get(c)! - 1); if (indeg.get(c) === 0) { q.push(c); q.sort(); } }
  }
  for (const t of [...tables].sort()) if (!out.includes(t)) out.push(t);   // vòng tròn: thứ tự tên (FK đã tắt khi chép)
  return out;
}

const CONFLICT_DELETE_TABLES = ['products', 'settings'];
const AUTH_USER_COLS = ['id', 'aud', 'role', 'email', 'encrypted_password', 'email_confirmed_at', 'last_sign_in_at',
  'raw_app_meta_data', 'raw_user_meta_data', 'banned_until', 'created_at', 'updated_at'];

async function tableCols(c: pg.Client, schema: string, table: string): Promise<{ name: string; type: string }[]> {
  return (await c.query(`select a.attname as name, format_type(a.atttypid, a.atttypmod) as type from pg_attribute a
     join pg_class cl on cl.oid=a.attrelid join pg_namespace n on n.oid=cl.relnamespace
     where n.nspname=$1 and cl.relname=$2 and a.attnum>0 and not a.attisdropped order by a.attnum`, [schema, table])).rows;
}

// Upsert 1 lô JSON (mảng dòng) vào bảng đích; trả về số dòng thêm mới / cập nhật
async function upsertBatch(tgt: pg.Client, fq: string, cols: string[], pk: string[], identity: boolean, json: string): Promise<{ ins: number; upd: number }> {
  const cl = cols.map(qi).join(', ');
  const nonPk = cols.filter((c) => !pk.includes(c));
  let sql = `insert into ${fq} as t (${cl})${identity ? ' overriding system value' : ''} select ${cl} from jsonb_populate_recordset(null::${fq}, $1::jsonb)`;
  if (pk.length) {
    sql += nonPk.length
      ? ` on conflict (${pk.map(qi).join(', ')}) do update set ${nonPk.map((c) => `${qi(c)} = excluded.${qi(c)}`).join(', ')}
         where row(${nonPk.map((c) => `t.${qi(c)}::text`).join(', ')}) is distinct from row(${nonPk.map((c) => `excluded.${qi(c)}::text`).join(', ')})`
      : ` on conflict (${pk.map(qi).join(', ')}) do nothing`;
  }
  sql += ' returning (xmax = 0) as ins';
  const r = await tgt.query(sql, [json]);
  const ins = r.rows.filter((x) => x.ins).length;
  return { ins, upd: r.rows.length - ins };
}

function noteRewrites(rw: UrlRewriter, rep: Report, table: string, pk: string[], rowText: string, phase: string) {
  let obj: any;
  try { obj = JSON.parse(rowText); } catch { return; }
  for (const [col, v] of Object.entries(obj)) {
    if (v == null) continue;
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    const r = rw.rewrite(s);
    if (r.from.length) rep.rewrite!.cells.push({ table, pk: Object.fromEntries(pk.map((k) => [k, obj[k]])), column: col, from: r.from, to: r.to, phase });
  }
}

async function copyData(src: pg.Client, tgt: pg.Client, sc: Catalog, tc: Catalog, o: MigrateOptions, rep: Report, rw: UrlRewriter) {
  const log = o.log;
  rep.rewrite = rep.rewrite || { cells: [], ensured: [], remainingSupabase: [] };
  await src.query('begin isolation level repeatable read read only');
  await tgt.query('begin');
  try {
    // --- auth.users ---
    const sUserCols = (await tableCols(src, 'auth', 'users')).map((c) => c.name);
    const tUserCols = (await tableCols(tgt, 'auth', 'users')).map((c) => c.name);
    const uCols = AUTH_USER_COLS.filter((c) => sUserCols.includes(c) && tUserCols.includes(c));
    const bannedExpr = sUserCols.includes('deleted_at') ? `case when u.deleted_at is not null then 'infinity'::timestamptz else u.banned_until end` : 'u.banned_until';
    const uSel = `jsonb_build_object(${uCols.map((c) => `'${c}', ${c === 'banned_until' ? bannedExpr : 'u.' + qi(c)}`).join(', ')})::text`;
    const users = (await src.query(`select ${uSel} as j from auth.users u order by u.id`)).rows.map((r) => r.j as string);
    const usersJson = `[${users.join(',')}]`;
    // email trùng nhưng khác id (user tạo sẵn ở đích)
    const clash = (await tgt.query(`select t.id::text, t.email from auth.users t join jsonb_to_recordset($1::jsonb) s(id uuid, email text)
        on lower(t.email) = lower(s.email) and t.id <> s.id`, [usersJson])).rows;
    if (clash.length) {
      const msg = `auth.users: ${clash.length} email ở đích trùng với user nguồn nhưng khác id: ${clash.slice(0, 5).map((x) => x.email).join(', ')}`;
      if (!o.force) throw new Fatal(msg + ' → xoá các user đó ở đích hoặc chạy với --force (sẽ xoá chúng).', 1);
      rep.warnings.push(msg + ' → đã xoá ở đích (--force)');
      await tgt.query(`delete from auth.users where id = any($1::uuid[])`, [clash.map((x) => x.id)]);
    }
    // xoá dòng hạt giống ở đích trùng khoá unique nhưng khác khoá chính (chỉ products/settings)
    const conflictsByTable = new Map<string, any[]>();
    for (const t of CONFLICT_DELETE_TABLES) {
      if (!sc.tables.has(t) || !tc.tables.has(t)) continue;
      const pk = tc.pks.get(t) || [];
      const commonCols = (tc.cols.get(t) || []).map((c) => c.column).filter((c) => (sc.cols.get(t) || []).some((x) => x.column === c));
      const srcJson = (await src.query(`select coalesce(jsonb_agg(jsonb_build_object(${[...new Set([...pk, ...(tc.uniques.get(t) || []).flat()])].filter((c) => commonCols.includes(c)).map((c) => `'${c}', t.${qi(c)}`).join(', ')})), '[]')::text as j from public.${qi(t)} t`)).rows[0].j;
      const deleted: any[] = [];
      for (const u of tc.uniques.get(t) || []) {
        if (!pk.length || !u.every((c) => commonCols.includes(c))) continue;
        const r = await tgt.query(`delete from public.${qi(t)} t using jsonb_populate_recordset(null::public.${qi(t)}, $1::jsonb) s
            where ${u.map((c) => `t.${qi(c)} = s.${qi(c)}`).join(' and ')} and row(${pk.map((c) => `t.${qi(c)}`).join(', ')}) is distinct from row(${pk.map((c) => `s.${qi(c)}`).join(', ')})
            returning jsonb_build_object(${[...new Set([...pk, ...u])].map((c) => `'${c}', t.${qi(c)}`).join(', ')}) as k`, [srcJson]);
        deleted.push(...r.rows.map((x) => x.k));
      }
      if (deleted.length) { conflictsByTable.set(t, deleted); log(` ! ${t}: xoá ${deleted.length} dòng ở đích trùng khoá unique với nguồn (dòng hạt giống): ${deleted.map((d) => JSON.stringify(d)).join(' ')}`); }
    }

    await tgt.query(`set local session_replication_role = replica`);   // tắt trigger người dùng + FK khi chép
    {
      let ins = 0, upd = 0;
      for (let i = 0; i < users.length; i += 500) {
        const r = await upsertBatch(tgt, 'auth.users', uCols, ['id'], false, `[${users.slice(i, i + 500).join(',')}]`);
        ins += r.ins; upd += r.upd;
      }
      rep.data!.tables.push({ table: 'auth.users', sourceRows: users.length, inserted: ins, updated: upd, unchanged: users.length - ins - upd, skippedColumns: sUserCols.filter((c) => !uCols.includes(c)), conflictsDeleted: clash, mode: 'upsert' });
      log(` - auth.users: ${users.length} dòng nguồn → thêm ${ins}, cập nhật ${upd}`);
    }
    // --- auth.identities ---
    const sIdCols = (await tableCols(src, 'auth', 'identities'));
    const tIdCols = (await tableCols(tgt, 'auth', 'identities'));
    if (sIdCols.length && tIdCols.length) {
      const has = (n: string) => sIdCols.some((c) => c.name === n);
      const idIsUuid = sIdCols.find((c) => c.name === 'id')?.type === 'uuid';
      const sel = `jsonb_build_object('id', ${idIsUuid ? 'i.id' : 'null'}, 'user_id', i.user_id, 'provider', i.provider,
          'provider_id', ${has('provider_id') ? 'coalesce(i.provider_id, i.id::text)' : 'i.id::text'}, 'identity_data', i.identity_data,
          'created_at', ${has('created_at') ? 'i.created_at' : 'now()'})::text`;
      const ids = (await src.query(`select ${sel} as j from auth.identities i where exists (select 1 from auth.users u where u.id = i.user_id) order by 1`)).rows.map((r) => r.j);
      let ins = 0, upd = 0;
      for (let i = 0; i < ids.length; i += 500) {
        const r = await tgt.query(`insert into auth.identities as t (id, user_id, provider, provider_id, identity_data, created_at)
            select coalesce(s.id, gen_random_uuid()), s.user_id, s.provider, s.provider_id, s.identity_data, coalesce(s.created_at, now())
            from jsonb_to_recordset($1::jsonb) s(id uuid, user_id uuid, provider text, provider_id text, identity_data jsonb, created_at timestamptz)
            on conflict (provider, provider_id) do update set user_id = excluded.user_id, identity_data = excluded.identity_data
            where row(t.user_id, t.identity_data::text) is distinct from row(excluded.user_id, excluded.identity_data::text)
            returning (xmax = 0) as ins`, [`[${ids.slice(i, i + 500).join(',')}]`]);
        const n = r.rows.filter((x) => x.ins).length; ins += n; upd += r.rows.length - n;
      }
      rep.data!.tables.push({ table: 'auth.identities', sourceRows: ids.length, inserted: ins, updated: upd, unchanged: ids.length - ins - upd, skippedColumns: [], conflictsDeleted: [], mode: 'upsert(provider,provider_id)' });
      log(` - auth.identities: ${ids.length} dòng nguồn → thêm ${ins}, cập nhật ${upd}`);
    }

    // --- bảng public theo thứ tự khoá ngoại ---
    const order = topoSort([...sc.tables.keys()], sc.fkDeps);
    for (const t of order) {
      const entry = { table: t, sourceRows: 0, inserted: 0, updated: 0, unchanged: 0, skippedColumns: [] as string[], conflictsDeleted: conflictsByTable.get(t) || [], mode: 'upsert', error: undefined as string | undefined };
      rep.data!.tables.push(entry);
      if (!tc.tables.has(t)) {
        entry.mode = 'skipped'; entry.error = 'bảng chưa có ở đích';
        entry.sourceRows = Number((await src.query(`select count(*)::int as n from public.${qi(t)}`)).rows[0].n);
        (o.dryRun ? rep.warnings : rep.errors).push(`Bảng ${t} chưa có ở đích → chưa chép ${entry.sourceRows} dòng${o.dryRun ? ' (dry-run: sẽ tạo ở lần chạy thật)' : ''}`);
        continue;
      }
      const sCols = sc.cols.get(t)!, tCols = tc.cols.get(t)!;
      const cols = tCols.filter((c) => c.generated === '' && sCols.some((s) => s.column === c.column)).map((c) => c.column);
      entry.skippedColumns = sCols.filter((s) => !cols.includes(s.column)).map((s) => s.column);
      if (entry.skippedColumns.length) rep.warnings.push(`Bảng ${t}: cột nguồn không chép được (chưa có ở đích): ${entry.skippedColumns.join(', ')}`);
      const pk = tc.pks.get(t) || [];
      const identity = tCols.some((c) => cols.includes(c.column) && c.identity !== '');
      const drop = sCols.map((c) => c.column).filter((c) => !cols.includes(c));
      const sel = `(to_jsonb(t)${drop.length ? ' - ' + `array[${drop.map((c) => pg.escapeLiteral(c)).join(',')}]::text[]` : ''})::text`;
      const ord = (sc.pks.get(t) || []).filter((c) => cols.includes(c));
      const fq = `public.${qi(t)}`;
      if (o.dryRun) await tgt.query('savepoint sp_t');
      try {
        if (!pk.length) {
          entry.mode = 'replace(no-pk)';
          await tgt.query(`delete from ${fq}`);
          rep.warnings.push(`Bảng ${t} không có khoá chính → xoá hết ở đích rồi chép lại`);
        }
        await src.query(`declare cur_mig no scroll cursor for select ${sel} as j from ${fq} t${ord.length ? ' order by ' + ord.map((c) => 't.' + qi(c)).join(', ') : ''}`);
        for (;;) {
          const rows = (await src.query('fetch 500 from cur_mig')).rows.map((r) => r.j as string);
          if (!rows.length) break;
          entry.sourceRows += rows.length;
          const out = rows.map((j) => {
            const r = rw.rewrite(j);
            if (r.from.length) noteRewrites(rw, rep, t, pk.length ? pk : ord, j, 'copy');
            return r.text;
          });
          const r = await upsertBatch(tgt, fq, cols, pk, identity, `[${out.join(',')}]`);
          entry.inserted += r.ins; entry.updated += r.upd;
        }
        await src.query('close cur_mig');
        entry.unchanged = entry.sourceRows - entry.inserted - entry.updated;
        if (o.dryRun) await tgt.query('release savepoint sp_t');
        log(` - ${t}: ${entry.sourceRows} dòng nguồn → thêm ${entry.inserted}, cập nhật ${entry.updated}${entry.conflictsDeleted.length ? `, xoá ${entry.conflictsDeleted.length} dòng trùng` : ''}`);
      } catch (e: any) {
        await src.query('close cur_mig').catch(() => {});
        if (!o.dryRun) throw new Fatal(`Chép bảng ${t} lỗi: ${e.message} → đã huỷ toàn bộ bước chép dữ liệu (rollback)`, 1);
        await tgt.query('rollback to savepoint sp_t');
        entry.error = e.message;
        rep.warnings.push(`(dry-run) Bảng ${t} sẽ lỗi nếu chưa áp schema: ${e.message}`);
      }
    }
    // --- sequence ---
    const srcSeq = new Map<string, string | null>((await src.query(`select sequencename, last_value::text as v from pg_sequences where schemaname='public'`)).rows.map((r) => [r.sequencename, r.v]));
    for (const r of (await tgt.query(`select c.relname as table, a.attname as column, pg_get_serial_sequence(format('public.%I', c.relname), a.attname) as seq
        from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='public' and c.relkind='r' and a.attnum>0 and not a.attisdropped
          and pg_get_serial_sequence(format('public.%I', c.relname), a.attname) is not null`)).rows) {
      const cur = (await tgt.query(`select last_value::text as v, is_called from ${r.seq}`)).rows[0];
      const mx = (await tgt.query(`select coalesce(max(${qi(r.column)}), 0)::text as m from public.${qi(r.table)}`)).rows[0].m;
      const sv = srcSeq.get(r.seq.split('.').pop()!.replace(/"/g, '')) ?? null;
      const want = [BigInt(mx), sv ? BigInt(sv) : 0n].reduce((a, b) => (a > b ? a : b));
      const curEff = cur.is_called ? BigInt(cur.v) : BigInt(cur.v) - 1n;
      if (want > curEff) {
        if (!o.dryRun) await tgt.query(`select setval($1, $2::bigint, true)`, [r.seq, want.toString()]);
        rep.data!.sequences.push({ sequence: r.seq, from: cur.v, to: want.toString() });
        log(` - sequence ${r.seq}: ${cur.v} → ${want}`);
      }
    }
    await src.query('commit');
    if (o.dryRun) { await tgt.query('rollback'); log(' (dry-run) đã ROLLBACK, đích không đổi'); }
    else await tgt.query('commit');
  } catch (e) {
    await src.query('rollback').catch(() => {});
    await tgt.query('rollback').catch(() => {});
    throw e;
  }
}

// ---------------------------------------------------------------- (c) storage
async function listSourceObjects(api: StorageApi, src: pg.Client | null, o: MigrateOptions): Promise<{ buckets: any[]; objects: SrcObject[] }> {
  const buckets = await api.buckets();
  const all = new Map<string, SrcObject>();
  for (const b of buckets) for (const x of await api.listAll(b.id, o.listPageSize)) all.set(`${x.bucket}/${x.name}`, x);
  // Làm giàu từ bảng storage.objects của Supabase (owner, id, object không hiện trong list)
  if (src) {
    try {
      for (const r of (await src.query(`select id::text, bucket_id, name, owner::text, metadata, created_at, updated_at from storage.objects`)).rows) {
        const k = `${r.bucket_id}/${r.name}`;
        const cur = all.get(k);
        if (cur) Object.assign(cur, { id: r.id, owner: r.owner, created_at: r.created_at ?? cur.created_at, updated_at: r.updated_at ?? cur.updated_at, metadata: cur.metadata ?? r.metadata });
        else if (buckets.some((b) => b.id === r.bucket_id)) all.set(k, { bucket: r.bucket_id, name: r.name, id: r.id, owner: r.owner, metadata: r.metadata, created_at: r.created_at, updated_at: r.updated_at });
      }
    } catch (e: any) { o.log(`   (không đọc được storage.objects nguồn: ${e.message})`); }
  }
  return { buckets, objects: [...all.values()] };
}

async function ensureBucket(tgt: pg.Pool | pg.Client, b: { id: string; name?: string; public?: boolean; created_at?: string }) {
  await tgt.query(`insert into storage.buckets (id, name, public, created_at) values ($1, $2, $3, coalesce($4::timestamptz, now()))
     on conflict (id) do update set name = excluded.name, public = excluded.public
     where row(storage.buckets.name, storage.buckets.public) is distinct from row(excluded.name, excluded.public)`,
  [b.id, b.name || b.id, !!b.public, b.created_at || null]);
}

// Tải 1 object (nếu cần) + ghi dòng storage.objects. Trả về FileRec.
async function syncObject(api: StorageApi, tgt: pg.Pool | pg.Client, o: MigrateOptions, root: string, x: SrcObject): Promise<FileRec> {
  const rec: FileRec = { bucket: x.bucket, name: x.name, size: 0, sha256: '', status: 'planned', sourceSize: x.metadata?.size ?? x.metadata?.contentLength };
  let file: string;
  try { file = diskPath(root, x.bucket, x.name); } catch (e: any) { rec.status = 'failed'; rec.error = `tên object không an toàn: ${e.message}`; return rec; }
  const cur = (await tgt.query(`select metadata from storage.objects where bucket_id = $1 and name = $2`, [x.bucket, x.name])).rows[0];
  let st = null as null | { size: number };
  try { const s = await stat(file); if (s.isFile()) st = { size: s.size }; } catch { /* chưa có */ }
  const srcSize = rec.sourceSize != null ? Number(rec.sourceSize) : null;
  const same = cur && st && srcSize != null && Number(cur.metadata?.size) === srcSize && st.size === srcSize
    && (x.metadata?.eTag == null || cur.metadata?.eTag === x.metadata.eTag);
  if (same) { rec.status = 'skipped'; rec.size = st!.size; rec.sha256 = await sha256File(file); return rec; }
  if (o.dryRun) { rec.status = 'planned'; return rec; }
  const tmpDir = path.join(root, '.tmp');
  await mkdirOwned(tmpDir, root);
  const tmp = path.join(tmpDir, randomUUID());
  try {
    const res = await api.download(x.bucket, x.name);
    const h = createHash('sha256'), m5 = createHash('md5');
    let size = 0;
    await pipeline(Readable.fromWeb(res.body as any), new Transform({ transform(ch, _e, cb) { size += ch.length; h.update(ch); m5.update(ch); cb(null, ch); } }), createWriteStream(tmp));
    if (srcSize != null && srcSize !== size) throw new Error(`dung lượng tải về ${size} ≠ nguồn ${srcSize}`);
    await mkdirOwned(path.dirname(file), root);
    await rename(tmp, file);
    await fixOwner(file);
    const meta = {
      eTag: `"${m5.digest('hex')}"`, size, mimetype: (res.headers.get('content-type') || '').split(';')[0] || mimeFromName(x.name),
      cacheControl: res.headers.get('cache-control') || 'max-age=3600', lastModified: new Date().toISOString(), contentLength: size, httpStatusCode: 200,
      ...(x.metadata && typeof x.metadata === 'object' ? x.metadata : {}),
    };
    if (!meta.size) { meta.size = size; meta.contentLength = size; }
    await tgt.query(`insert into storage.objects (id, bucket_id, name, owner, metadata, created_at, updated_at)
        values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4::uuid, $5::jsonb, coalesce($6::timestamptz, now()), coalesce($7::timestamptz, now()))
        on conflict (bucket_id, name) do update set owner = excluded.owner, metadata = excluded.metadata, created_at = excluded.created_at, updated_at = excluded.updated_at`,
    [x.id || null, x.bucket, x.name, x.owner && /^[0-9a-f-]{36}$/i.test(x.owner) ? x.owner : null, JSON.stringify(meta), x.created_at || null, x.updated_at || null]);
    rec.status = 'downloaded'; rec.size = size; rec.sha256 = h.digest('hex');
  } catch (e: any) {
    rec.status = 'failed'; rec.error = e.message;
  } finally { await rm(tmp, { force: true }).catch(() => {}); }
  return rec;
}

async function copyStorage(api: StorageApi, src: pg.Client | null, tgt: pg.Pool, o: MigrateOptions, rep: Report, root: string, recs: Map<string, FileRec>): Promise<SrcObject[]> {
  const { buckets, objects: objs } = await listSourceObjects(api, src, o);
  rep.storage = { buckets: [], files: [] };
  for (const b of buckets) {
    if (!o.dryRun) await ensureBucket(tgt, b);
    const extra: any = {};
    if (b.file_size_limit) extra.file_size_limit = b.file_size_limit;
    if (b.allowed_mime_types) extra.allowed_mime_types = b.allowed_mime_types;
    if (Object.keys(extra).length) rep.warnings.push(`Bucket ${b.id} có giới hạn riêng ở Supabase (${JSON.stringify(extra)}) — kho tự host không lưu các cột này (covers: chỉ ảnh, ≤50MB)`);
  }
  await pool(objs, o.concurrency, async (x) => {
    const r = await syncObject(api, tgt, o, root, x);
    recs.set(`${x.bucket}/${x.name}`, r);
    if (r.status === 'failed') rep.errors.push(`File ${x.bucket}/${x.name}: ${r.error}`);
  });
  for (const b of buckets) {
    const mine = [...recs.values()].filter((r) => r.bucket === b.id);
    const s = { id: b.id, public: !!b.public, sourceObjects: objs.filter((x) => x.bucket === b.id).length,
      sourceBytes: objs.filter((x) => x.bucket === b.id).reduce((a, x) => a + Number(x.metadata?.size ?? 0), 0),
      downloaded: mine.filter((r) => r.status === 'downloaded').length, skipped: mine.filter((r) => r.status === 'skipped').length,
      planned: mine.filter((r) => r.status === 'planned').length, failed: mine.filter((r) => r.status === 'failed').length };
    rep.storage.buckets.push(s);
    o.log(` - bucket ${b.id}${b.public ? ' (public)' : ''}: ${s.sourceObjects} object → tải ${s.downloaded}, giữ ${s.skipped}${s.planned ? `, (dry-run) sẽ tải ${s.planned}` : ''}${s.failed ? `, LỖI ${s.failed}` : ''}`);
  }
  return objs;
}

// ---------------------------------------------------------------- (d) rewrite
type TextCol = { schema: string; table: string; column: string; type: string; pk: string[] };
async function textColumns(c: pg.Client, includeAuth: boolean): Promise<TextCol[]> {
  const rows = (await c.query(`select n.nspname as schema, cl.relname as table, a.attname as column, format_type(a.atttypid, a.atttypmod) as type,
      array(select pa.attname::text from pg_index ix join unnest(ix.indkey) with ordinality k(n,o) on true
            join pg_attribute pa on pa.attrelid=cl.oid and pa.attnum=k.n where ix.indrelid=cl.oid and ix.indisprimary order by k.o) as pk
    from pg_attribute a join pg_class cl on cl.oid=a.attrelid join pg_namespace n on n.oid=cl.relnamespace join pg_type ty on ty.oid=a.atttypid
    left join pg_type el on el.oid = ty.typelem and ty.typcategory = 'A'
    where cl.relkind in ('r','p') and a.attnum>0 and not a.attisdropped and a.attgenerated = ''
      and (n.nspname='public' ${includeAuth ? `or (n.nspname='auth' and cl.relname in ('users','identities'))` : ''})
      and (ty.typcategory = 'S' or ty.typname in ('json','jsonb') or (ty.typcategory='A' and (el.typcategory='S' or el.typname in ('json','jsonb'))))
      and not exists (select 1 from pg_depend d where d.objid = cl.oid and d.deptype = 'e')`)).rows;
  return rows;
}

async function rewriteUrls(api: StorageApi | null, tgt: pg.Client, o: MigrateOptions, rep: Report, rw: UrlRewriter, root: string, recs: Map<string, FileRec>) {
  rep.rewrite = rep.rewrite || { cells: [], ensured: [], remainingSupabase: [] };
  // 1) URL còn sót trong đích (vd. đã chép bằng cách khác) → thay tại chỗ
  let changed = 0;
  for (const c of await textColumns(tgt, false)) {
    if (!c.pk.length) continue;
    const pkSel = `jsonb_build_object(${c.pk.map((k) => `'${k}', t.${qi(k)}`).join(', ')})::text`;
    const rows = (await tgt.query(`select ${pkSel} as k, t.${qi(c.column)}::text as v from public.${qi(c.table)} t where t.${qi(c.column)}::text like '%/storage/v1/%'`)).rows;
    for (const r of rows) {
      const x = rw.rewrite(r.v);
      if (!x.from.length) continue;
      rep.rewrite.cells.push({ table: c.table, pk: JSON.parse(r.k), column: c.column, from: x.from, to: x.to, phase: 'in-place' });
      if (o.dryRun) continue;
      await tgt.query(`update public.${qi(c.table)} t set ${qi(c.column)} = $1::${c.type}
          where (${c.pk.map((k) => `t.${qi(k)}`).join(', ')}) = (select ${c.pk.map((k) => `s.${qi(k)}`).join(', ')} from jsonb_populate_record(null::public.${qi(c.table)}, $2::jsonb) s)`, [x.text, r.k]);
      changed++;
    }
  }
  for (const cell of rep.rewrite.cells) o.log(` - ${cell.phase === 'copy' ? 'thay khi chép' : o.dryRun ? '(dry-run) sẽ thay' : 'đã thay'}: ${cell.table} ${JSON.stringify(cell.pk)} .${cell.column}: ${cell.from.join(' ')} → ${cell.to.join(' ')}`);
  if (changed) o.log(` - đã cập nhật ${changed} ô trong đích`);
  // 2) Đảm bảo mọi object được tham chiếu đã có ở đích (tải nếu list không thấy)
  for (const ref of rw.refs.values()) {
    const k = `${ref.bucket}/${ref.name}`;
    let file: string | null = null;
    try { file = diskPath(root, ref.bucket, ref.name); } catch { /* đã lọc ở rewrite */ }
    const row = (await tgt.query(`select 1 from storage.objects where bucket_id=$1 and name=$2`, [ref.bucket, ref.name])).rows[0];
    if (row && file && existsSync(file)) { rep.rewrite.ensured.push({ object: k, status: 'present' }); continue; }
    if (o.dryRun || !api) { rep.rewrite.ensured.push({ object: k, status: o.dryRun ? 'would-download' : 'missing' }); continue; }
    const bucket = (await tgt.query(`select 1 from storage.buckets where id=$1`, [ref.bucket])).rows[0];
    if (!bucket) {
      let pub = false;
      try { pub = !!(await api.buckets()).find((b) => b.id === ref.bucket)?.public; } catch { /* bỏ */ }
      await ensureBucket(tgt, { id: ref.bucket, public: pub });
    }
    const r = await syncObject(api, tgt, o, root, { bucket: ref.bucket, name: ref.name });
    recs.set(k, r);
    rep.rewrite.ensured.push({ object: k, status: r.status, error: r.error });
    if (r.status === 'failed') rep.errors.push(`Object được tham chiếu ${k} không tải được: ${r.error}`);
    else o.log(` - tải thêm object được tham chiếu nhưng không có trong danh sách: ${k}`);
  }
  for (const ref of rw.refs.values()) {
    const b = (await tgt.query(`select public from storage.buckets where id=$1`, [ref.bucket])).rows[0];
    if (b && !b.public) rep.warnings.push(`URL công khai trỏ vào bucket riêng tư ${ref.bucket}/${ref.name} → sẽ 404 trên /object/public (cần signed URL)`);
  }
}

// ---------------------------------------------------------------- (e) verify
async function rowsByPk(c: pg.Client, table: string, cols: string[], pk: string[]): Promise<Map<string, string>> {
  const all = (await c.query(`select ${pk.length ? `jsonb_build_array(${pk.map((k) => `t.${qi(k)}`).join(', ')})::text` : `''`} as k,
      (${jsonObj(cols, 't')})::text as j from ${table} t`)).rows;
  const m = new Map<string, string>();
  all.forEach((r, i) => m.set(pk.length ? r.k : r.j + '#' + i, r.j));
  return m;
}

async function verify(src: pg.Client, tgt: pg.Client, o: MigrateOptions, rep: Report, rw: UrlRewriter, root: string, srcObjects: SrcObject[] | null, recs: Map<string, FileRec>) {
  const v: NonNullable<Report['verify']> = { ok: true, tables: [], fk: [], storage: [], references: [], passwords: { users: 0, identical: 0, mismatched: [], sample: [] }, logins: [] };
  rep.verify = v;
  const fail = (m: string) => { v.ok = false; (o.dryRun ? rep.warnings : rep.errors).push(o.dryRun ? `(dry-run, chưa chép) ${m}` : m); };
  const sc = await readCatalog(src), tc = await readCatalog(tgt);
  // 1) số dòng + nội dung (sau khi viết lại URL) cho auth.users + mọi bảng public
  const plan: { name: string; srcT: string; tgtT: string; cols: string[]; pk: string[]; srcExpr?: Record<string, string> }[] = [];
  {
    const sU = (await tableCols(src, 'auth', 'users')).map((c) => c.name), tU = (await tableCols(tgt, 'auth', 'users')).map((c) => c.name);
    plan.push({ name: 'auth.users', srcT: 'auth.users', tgtT: 'auth.users', cols: AUTH_USER_COLS.filter((c) => sU.includes(c) && tU.includes(c) && c !== 'banned_until'), pk: ['id'] });
  }
  for (const t of sc.tables.keys()) {
    if (!tc.tables.has(t)) { fail(`Kiểm tra: bảng ${t} không có ở đích`); continue; }
    const cols = tc.cols.get(t)!.filter((c) => c.generated === '' && sc.cols.get(t)!.some((s) => s.column === c.column)).map((c) => c.column);
    const pk = (tc.pks.get(t) || []).filter((k) => cols.includes(k));
    plan.push({ name: t, srcT: `public.${qi(t)}`, tgtT: `public.${qi(t)}`, cols, pk });
  }
  await src.query('begin isolation level repeatable read read only');
  try {
    for (const p of plan) {
      const s = await rowsByPk(src, p.srcT, p.cols, p.pk);
      const t = await rowsByPk(tgt, p.tgtT, p.cols, p.pk);
      let missing = 0, diff = 0;
      const samples: string[] = [];
      for (const [k, j] of s) {
        const tj = t.get(k);
        if (tj === undefined) { missing++; if (samples.length < 5) samples.push(`thiếu ${k}`); continue; }
        if (rw.rewrite(j).text !== tj) { diff++; if (samples.length < 5) samples.push(`khác ${k}`); }
      }
      const extra = [...t.keys()].filter((k) => !s.has(k)).length;
      const status = missing || diff ? 'FAIL' : extra ? 'OK(+đích có thêm)' : 'OK';
      v.tables.push({ table: p.name, source: s.size, target: t.size, missingInTarget: missing, contentDiff: diff, extraInTarget: extra, status, samples });
      if (missing || diff) fail(`Bảng ${p.name}: nguồn ${s.size}, đích ${t.size}, thiếu ${missing}, khác nội dung ${diff} (${samples.join('; ')})`);
      if (extra) rep.warnings.push(`Bảng ${p.name}: đích có thêm ${extra} dòng không có ở nguồn`);
    }
    // 2) hash mật khẩu giống hệt từng byte
    const sp = (await src.query(`select id::text, email, encrypted_password from auth.users`)).rows;
    const tp = new Map((await tgt.query(`select id::text, encrypted_password from auth.users`)).rows.map((r) => [r.id, r.encrypted_password]));
    v.passwords.users = sp.length;
    for (const r of sp) {
      if (tp.get(r.id) === r.encrypted_password) v.passwords.identical++;
      else v.passwords.mismatched.push(r.email || r.id);
    }
    const shuffled = [...sp].sort(() => Math.random() - 0.5).slice(0, o.sampleUsers);
    v.passwords.sample = shuffled.map((r) => `${r.email || r.id}: ${tp.get(r.id) === r.encrypted_password ? 'giống hệt' : 'KHÁC'}`);
    if (v.passwords.mismatched.length) fail(`Hash mật khẩu khác ở ${v.passwords.mismatched.length} user: ${v.passwords.mismatched.slice(0, 5).join(', ')}`);
    await src.query('commit');
  } catch (e) { await src.query('rollback').catch(() => {}); throw e; }
  // 3) đăng nhập thử bằng mật khẩu cũ (MIGRATION_TEST_LOGINS)
  for (const l of o.testLogins) {
    const r = (await tgt.query(`select encrypted_password from auth.users where lower(email) = lower($1)`, [l.email])).rows[0];
    const ok = !!r?.encrypted_password && (await bcrypt.compare(l.password, r.encrypted_password).catch(() => false));
    v.logins.push({ email: l.email, ok, error: r ? undefined : 'không thấy user' });
    if (!ok) fail(`Đăng nhập thử ${l.email} THẤT BẠI`);
  }
  // 4) toàn vẹn khoá ngoại ở đích (đã tắt FK khi chép)
  for (const fk of (await tgt.query(`select co.conname, co.conrelid::regclass::text as child, co.confrelid::regclass::text as parent,
        array(select a.attname::text from unnest(co.conkey) with ordinality k(n,o) join pg_attribute a on a.attrelid=co.conrelid and a.attnum=k.n order by k.o) as ccols,
        array(select a.attname::text from unnest(co.confkey) with ordinality k(n,o) join pg_attribute a on a.attrelid=co.confrelid and a.attnum=k.n order by k.o) as pcols
      from pg_constraint co join pg_namespace n on n.oid = (select relnamespace from pg_class where oid=co.conrelid)
      where co.contype='f' and n.nspname in ('public','auth','storage')`)).rows) {
    const n = Number((await tgt.query(`select count(*)::int as n from ${fk.child} c where ${fk.ccols.map((x: string) => `c.${qi(x)} is not null`).join(' and ')}
        and not exists (select 1 from ${fk.parent} p where ${fk.pcols.map((x: string, i: number) => `p.${qi(x)} = c.${qi(fk.ccols[i])}`).join(' and ')})`)).rows[0].n);
    v.fk.push({ constraint: fk.conname, table: fk.child, references: fk.parent, violations: n });
    if (n) fail(`Khoá ngoại ${fk.child}.${fk.conname} → ${fk.parent}: ${n} dòng mồ côi`);
  }
  // 5) file: số lượng / dung lượng / sha256 theo bucket
  if (srcObjects) {
    const byB = new Map<string, SrcObject[]>();
    for (const x of srcObjects) byB.set(x.bucket, [...(byB.get(x.bucket) || []), x]);
    for (const [b, list] of byB) {
      let okN = 0, bytesSrc = 0, bytesDisk = 0;
      const bad: string[] = [];
      for (const x of list) {
        const sz = Number(x.metadata?.size ?? x.metadata?.contentLength ?? NaN);
        if (!Number.isNaN(sz)) bytesSrc += sz;
        let f: string;
        try { f = diskPath(root, b, x.name); } catch { bad.push(`${x.name} (tên không an toàn)`); continue; }
        const row = (await tgt.query(`select metadata from storage.objects where bucket_id=$1 and name=$2`, [b, x.name])).rows[0];
        let st = null;
        try { st = await stat(f); } catch { /* thiếu */ }
        if (!row || !st || (!Number.isNaN(sz) && st.size !== sz)) { bad.push(`${x.name}${!row ? ' (thiếu dòng storage.objects)' : !st ? ' (thiếu file)' : ` (dung lượng ${st.size} ≠ ${sz})`}`); continue; }
        bytesDisk += st.size; okN++;
        const k = `${b}/${x.name}`;
        const rec = recs.get(k);
        if (!rec || !rec.sha256) recs.set(k, { bucket: b, name: x.name, size: st.size, sha256: await sha256File(f), status: rec?.status || 'skipped' });
      }
      const tgtRows = (await tgt.query(`select count(*)::int as n, coalesce(sum((metadata->>'size')::bigint),0)::text as bytes from storage.objects where bucket_id=$1`, [b])).rows[0];
      v.storage.push({ bucket: b, sourceObjects: list.length, sourceBytes: bytesSrc, targetRows: tgtRows.n, targetRowBytes: Number(tgtRows.bytes), verifiedOnDisk: okN, diskBytes: bytesDisk, problems: bad.slice(0, 20), status: bad.length ? 'FAIL' : 'OK' });
      if (bad.length) fail(`Bucket ${b}: ${bad.length}/${list.length} file chưa đúng: ${bad.slice(0, 5).join(', ')}`);
    }
  }
  // 6) mọi URL /storage/v1/object/public/... trong dữ liệu trỏ tới file có thật
  const seen = new Set<string>();
  for (const c of await textColumns(tgt, false)) {
    const rows = (await tgt.query(`select t.${qi(c.column)}::text as v from public.${qi(c.table)} t where t.${qi(c.column)}::text like '%/storage/v1/object/public/%'`)).rows;
    for (const r of rows) for (const m of String(r.v).matchAll(LOCAL_REF_RX)) {
      let name: string;
      try { name = normalizeKey(m[2].split('/').map((s) => decodeURIComponent(s)).join('/')); } catch { continue; }
      const k = `${m[1]}/${name}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const row = (await tgt.query(`select 1 from storage.objects where bucket_id=$1 and name=$2`, [m[1], name])).rows[0];
      let exists = false;
      try { exists = existsSync(diskPath(root, m[1], name)); } catch { /* bỏ */ }
      v.references.push({ object: k, column: `${c.table}.${c.column}`, ok: !!row && exists });
      if (!row || !exists) fail(`Dữ liệu ${c.table}.${c.column} trỏ tới ${k} nhưng file không có trong kho`);
    }
  }
  // 7) chuỗi 'supabase.co' còn sót → cảnh báo
  for (const c of await textColumns(tgt, true)) {
    const pkSel = c.pk.length ? `jsonb_build_object(${c.pk.map((k) => `'${k}', t.${qi(k)}`).join(', ')})::text` : `''`;
    const rows = (await tgt.query(`select ${pkSel} as k, substring(t.${qi(c.column)}::text from position('supabase.co' in t.${qi(c.column)}::text) - 60 for 140) as s
        from ${qt(c.schema, c.table)} t where t.${qi(c.column)}::text ilike '%supabase.co%'`)).rows;
    for (const r of rows) {
      const item = { table: `${c.schema}.${c.table}`, pk: r.k ? JSON.parse(r.k) : null, column: c.column, snippet: r.s };
      rep.rewrite = rep.rewrite || { cells: [], ensured: [], remainingSupabase: [] };
      rep.rewrite.remainingSupabase.push(item);
      rep.warnings.push(`Còn chuỗi supabase.co: ${item.table} ${r.k} .${c.column}: …${r.s}…`);
    }
  }
}

// ---------------------------------------------------------------- output
function printSummary(rep: Report, log: (s: string) => void) {
  log('\n================ TÓM TẮT CHUYỂN DỮ LIỆU ================');
  log(`Chế độ: ${rep.dryRun ? 'DRY-RUN (không ghi gì)' : 'CHẠY THẬT'} · bước: ${rep.steps.join(', ')}`);
  if (rep.schema) log(`Schema: ${rep.schema.diffs.filter((d) => d.status !== 'extra').length} khác biệt, áp ${rep.schema.ddlApplied} DDL, lỗi ${rep.schema.ddlFailed}, không an toàn ${rep.schema.unsafe}`);
  if (rep.data) {
    const t = rep.data.tables;
    log(`Dữ liệu: ${t.length} bảng, ${t.reduce((a, x) => a + x.sourceRows, 0)} dòng nguồn, thêm ${t.reduce((a, x) => a + x.inserted, 0)}, cập nhật ${t.reduce((a, x) => a + x.updated, 0)}`);
  }
  if (rep.storage) log(`Kho file: ${rep.storage.buckets.map((b) => `${b.id}=${b.sourceObjects} (tải ${b.downloaded}, giữ ${b.skipped}${b.failed ? `, lỗi ${b.failed}` : ''})`).join(' · ')}`);
  if (rep.rewrite) log(`URL Supabase viết lại: ${rep.rewrite.cells.length} ô · còn sót 'supabase.co': ${rep.rewrite.remainingSupabase.length}`);
  if (rep.verify) {
    log('Kiểm tra bảng (nguồn → đích):');
    for (const t of rep.verify.tables) log(`   ${t.status.padEnd(18)} ${t.table.padEnd(22)} ${String(t.source).padStart(6)} → ${String(t.target).padStart(6)}${t.missingInTarget ? ` thiếu ${t.missingInTarget}` : ''}${t.contentDiff ? ` khác ${t.contentDiff}` : ''}`);
    log(`Khoá ngoại: ${rep.verify.fk.filter((f) => f.violations).length ? 'LỖI' : 'OK'} (${rep.verify.fk.length} ràng buộc)`);
    for (const s of rep.verify.storage) log(`File ${s.bucket}: nguồn ${s.sourceObjects} (${s.sourceBytes} B) · đích ${s.verifiedOnDisk} trên đĩa (${s.diskBytes} B) → ${s.status}`);
    log(`Hash mật khẩu: ${rep.verify.passwords.identical}/${rep.verify.passwords.users} giống hệt${rep.verify.logins.length ? ` · đăng nhập thử: ${rep.verify.logins.filter((l) => l.ok).length}/${rep.verify.logins.length} OK` : ''}`);
    log(`URL nội bộ trỏ tới file: ${rep.verify.references.filter((r) => r.ok).length}/${rep.verify.references.length} có thật`);
  }
  if (rep.warnings.length) { log(`CẢNH BÁO (${rep.warnings.length}):`); for (const w of rep.warnings.slice(0, 50)) log(`  ! ${w}`); }
  if (rep.errors.length) { log(`LỖI (${rep.errors.length}):`); for (const e of rep.errors.slice(0, 50)) log(`  ✗ ${e}`); }
  if (rep.reportFile) log(`Báo cáo JSON: ${rep.reportFile}`);
  log(rep.ok ? '✓ KẾT QUẢ: ĐẠT' : '✗ KẾT QUẢ: KHÔNG ĐẠT');
}

// ---------------------------------------------------------------- CLI
const HELP = `Dùng: node dist/scripts/migrate-from-supabase.js [--dry-run] [--only=db,storage,rewrite,verify] [--force] [--sync-definitions]
  --dry-run            chỉ so sánh/đếm/báo cáo, không ghi gì vào DB đích hay kho file
  --only=...           chỉ chạy các bước: schema | db (gồm schema) | storage | rewrite | verify
  --force              vẫn chạy khi schema lệch kiểu cột / email user trùng (xoá user trùng ở đích)
  --sync-definitions   thay hàm/policy/trigger khác định nghĩa bằng bản ở Supabase
Biến môi trường: SUPABASE_DB_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DATABASE_URL, STORAGE_ROOT,
  MIGRATION_REPORT_DIR, SUPABASE_PUBLIC_URL (URL gốc trong dữ liệu, mặc định = SUPABASE_URL),
  SUPABASE_DB_SSL=no-verify|verify|disable (mặc định no-verify), SUPABASE_DB_CA (file CA khi verify),
  MIGRATION_TEST_LOGINS="email:matkhau;email2:matkhau2", MIGRATION_SAMPLE_USERS (20), MIGRATION_CONCURRENCY (4),
  MIGRATION_REWRITE_BASE (vd. https://zizichinese.com nếu muốn URL tuyệt đối; mặc định URL tương đối)`;

export function optionsFromEnv(argv: string[], env: NodeJS.ProcessEnv, log: (s: string) => void = console.log): MigrateOptions {
  const flags = new Set(argv.filter((a) => a.startsWith('--') && !a.includes('=')));
  const kv = Object.fromEntries(argv.filter((a) => a.includes('=')).map((a) => a.replace(/^--/, '').split(/=(.*)/s).slice(0, 2)));
  const all: Step[] = ['schema', 'db', 'storage', 'rewrite', 'verify'];
  let steps = new Set<Step>(all);
  if (kv.only) {
    const want = String(kv.only).split(',').map((s) => s.trim()).filter(Boolean);
    for (const w of want) if (!all.includes(w as Step)) throw new Fatal(`--only không hợp lệ: ${w}`, 3);
    steps = new Set(want as Step[]);
    if (steps.has('db')) steps.add('schema');
  }
  const storageRoot = env.STORAGE_ROOT || '/data/storage';
  if (!env.DATABASE_URL) throw new Fatal('Thiếu DATABASE_URL', 3);
  const ssl = (env.SUPABASE_DB_SSL || 'no-verify') as MigrateOptions['sourceSsl'];
  if (!['no-verify', 'verify', 'disable'].includes(ssl)) throw new Fatal('SUPABASE_DB_SSL phải là no-verify|verify|disable', 3);
  return {
    sourceDbUrl: env.SUPABASE_DB_URL || undefined,
    supabaseUrl: env.SUPABASE_URL || undefined,
    publicUrls: (env.SUPABASE_PUBLIC_URL || '').split(',').map((s) => s.trim()).filter(Boolean),
    serviceKey: env.SUPABASE_SERVICE_ROLE_KEY || undefined,
    targetDbUrl: env.DATABASE_URL,
    storageRoot,
    reportDir: env.MIGRATION_REPORT_DIR || path.join(path.dirname(path.resolve(storageRoot)), 'migration-reports'),
    dryRun: flags.has('--dry-run'),
    force: flags.has('--force'),
    syncDefinitions: flags.has('--sync-definitions'),
    steps,
    sourceSsl: ssl,
    sourceCa: undefined,
    listPageSize: Number(env.MIGRATION_LIST_PAGE || 1000),
    sampleUsers: Number(env.MIGRATION_SAMPLE_USERS || 20),
    testLogins: (env.MIGRATION_TEST_LOGINS || '').split(';').map((s) => s.trim()).filter(Boolean).map((s) => {
      const i = s.indexOf(':'); return { email: s.slice(0, i), password: s.slice(i + 1) };
    }),
    concurrency: Number(env.MIGRATION_CONCURRENCY || 4),
    rewriteBase: (env.MIGRATION_REWRITE_BASE || '').replace(/\/$/, ''),
    log,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return 0; }
  let o: MigrateOptions;
  try {
    o = optionsFromEnv(argv, process.env);
    if (process.env.SUPABASE_DB_CA) o.sourceCa = await readFile(process.env.SUPABASE_DB_CA, 'utf8');
  } catch (e: any) { console.error(e.message + '\n\n' + HELP); return 3; }
  const rep = await runMigration(o);
  return rep.ok ? 0 : ((rep as any).exitCode || 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
