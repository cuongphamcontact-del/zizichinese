// Kho file tương thích Supabase Storage (storage-js 2.x) cho /storage/v1/*
//  - File thật: config.storageRoot/<bucket>/<path>; siêu dữ liệu: bảng storage.objects.
//  - QUYỀN: mọi thao tác ghi/đọc siêu dữ liệu chạy DƯỚI QUYỀN người gọi (asUser) → policy RLS
//    trên storage.objects (vd. "covers admin insert") quyết định y như Supabase.
//  - Upload: ghi file tạm → ghi DB (RLS) → chuyển file vào chỗ thật. RLS từ chối → 403, không đụng file.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import type pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { asUser, pool } from '../lib/db.js';
import { userFromAuthHeader, verifyToken } from '../lib/jwt.js';
import { checkBucket, diskPath, mimeAllowed, mimeFromName, normalizeKey, PathError } from './paths.js';
import { signObjectUrl, verifyObjectToken } from './sign.js';

export const MAX_FILE_SIZE = 50 * 1024 * 1024;
// Danh sách mimetype mặc định theo bucket (nếu bảng buckets có cột allowed_mime_types thì cột đó được ưu tiên)
const DEFAULT_MIME_ALLOW: Record<string, string[]> = { covers: ['image/*'] };
// Ảnh/tài liệu có thể chứa script khi mở trực tiếp trên cùng domain → luôn kèm CSP sandbox
const SANDBOX_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
const ATTACH_MIME = /^(text\/html|application\/xhtml|text\/xml|application\/xml|application\/javascript|text\/javascript)/i;

type Principal = { kind: 'service' } | { kind: 'user'; id: string } | { kind: 'anon' };
type Bucket = { id: string; name: string; public: boolean; allowed_mime_types?: string[] | null; file_size_limit?: number | null; [k: string]: unknown };

class HttpErr extends Error {
  constructor(public status: number, public error: string, message: string) { super(message); }
}
const bad = (msg: string) => new HttpErr(400, 'Bad Request', msg);
const notFound = (msg = 'Object not found') => new HttpErr(404, 'not_found', msg);

function sendErr(reply: FastifyReply, e: unknown) {
  if (e instanceof HttpErr) return reply.code(e.status).send({ statusCode: String(e.status), error: e.error, message: e.message });
  if (e instanceof PathError) return reply.code(400).send({ statusCode: '400', error: 'InvalidKey', message: e.message });
  const pe = e as { code?: string; message?: string };
  if (pe?.code === '42501') return reply.code(403).send({ statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' });
  if (pe?.code === '23505') return reply.code(409).send({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });
  reply.log?.error?.(e);
  return reply.code(500).send({ statusCode: '500', error: 'internal', message: 'Lỗi máy chủ kho file' });
}

async function principal(req: FastifyRequest): Promise<Principal> {
  const h = req.headers.authorization;
  const u = await userFromAuthHeader(h);
  if (u?.sub) return { kind: 'user', id: String(u.sub) };
  const t = (h || '').replace(/^Bearer\s+/i, '').trim();
  if (t) { const c = await verifyToken(t); if (c?.role === 'service_role') return { kind: 'service' }; }
  return { kind: 'anon' };   // không token / khoá anon cũ của Supabase / token lạ
}

// Chạy fn trong 1 transaction theo quyền người gọi (service_role = quyền chủ, bỏ qua RLS như Supabase)
async function runAs<T>(p: Principal, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  if (p.kind !== 'service') return asUser(p.kind === 'user' ? p.id : null, fn);
  const c = await pool.connect();
  try {
    await c.query('begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}

async function getBucket(id: string): Promise<Bucket> {
  checkBucket(id);
  const r = await pool.query('select to_jsonb(b) as b from storage.buckets b where b.id = $1', [id]);
  if (!r.rows[0]) throw new HttpErr(404, 'Bucket not found', 'Bucket not found');
  return r.rows[0].b as Bucket;
}

// Lấy phần đường dẫn sau tiền tố (từ URL thô, giải mã 1 lần) rồi kiểm tra an toàn
function keyFrom(req: FastifyRequest, prefix: string): { bucket: string; key: string } {
  const rawPath = req.url.split('?')[0];
  if (!rawPath.startsWith(prefix)) throw bad('URL không hợp lệ');
  const rest = rawPath.slice(prefix.length);
  const i = rest.indexOf('/');
  if (i <= 0) throw bad('Thiếu đường dẫn file');
  let bucket: string, key: string;
  try { bucket = decodeURIComponent(rest.slice(0, i)); key = decodeURIComponent(rest.slice(i + 1)); } catch { throw bad('URL mã hoá sai'); }
  return { bucket: checkBucket(bucket), key: normalizeKey(key) };
}
function bucketFrom(req: FastifyRequest, prefix: string): string {
  const rawPath = req.url.split('?')[0];
  let b = rawPath.slice(prefix.length).replace(/\/+$/, '');
  try { b = decodeURIComponent(b); } catch { throw bad('URL mã hoá sai'); }
  return checkBucket(b);
}

async function readJson(req: FastifyRequest): Promise<any> {
  const body = req.body as any;
  if (!body) return {};
  if (typeof body.pipe !== 'function') return body;
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of body as AsyncIterable<Buffer>) {
    n += ch.length;
    if (n > 1024 * 1024) throw new HttpErr(413, 'Payload too large', 'Body quá lớn');
    chunks.push(ch);
  }
  const s = Buffer.concat(chunks).toString('utf8').trim();
  if (!s) return {};
  try { return JSON.parse(s); } catch { throw bad('JSON không hợp lệ'); }
}

// Ghi stream vào file, đếm dung lượng + md5 (eTag giống Supabase), chặn quá giới hạn
async function saveStream(src: NodeJS.ReadableStream, dest: string, limit: number): Promise<{ size: number; md5: string }> {
  const h = createHash('md5');
  let size = 0;
  const meter = new Transform({
    transform(ch: Buffer, _e, cb) {
      size += ch.length;
      if (size > limit) return cb(new HttpErr(413, 'Payload too large', `File vượt giới hạn ${Math.round(limit / 1024 / 1024)}MB`));
      h.update(ch); cb(null, ch);
    },
  });
  await pipeline(src, meter, createWriteStream(dest, { mode: 0o644 }));
  return { size, md5: h.digest('hex') };
}

function parseCacheControl(v: unknown): string {
  const s = String(v ?? '').trim();
  const m = s.match(/max-age=(\d+)/) || s.match(/^(\d+)$/);
  return m ? `max-age=${m[1]}` : 'max-age=3600';
}

async function pruneEmptyDirs(file: string, stopAt: string) {
  let d = path.dirname(file);
  while (d.startsWith(stopAt + path.sep)) {
    try { await rmdir(d); } catch { return; }
    d = path.dirname(d);
  }
}

const OBJ_COLS = 'id, bucket_id, name, owner, metadata, created_at, updated_at';
const toFileObject = (r: any) => ({
  name: r.name, id: r.id, bucket_id: r.bucket_id, owner: r.owner,
  updated_at: r.updated_at, created_at: r.created_at, last_accessed_at: r.updated_at, metadata: r.metadata,
});

// ---------- Upload (POST = tạo, x-upsert: true = ghi đè; PUT = cập nhật/ghi đè) ----------
async function handleUpload(req: FastifyRequest, reply: FastifyReply, method: 'POST' | 'PUT') {
  let tmp: string | null = null;
  try {
    const { bucket, key } = keyFrom(req, '/storage/v1/object/');
    const who = await principal(req);
    const b = await getBucket(bucket);
    const limit = Math.min(MAX_FILE_SIZE, Number(b.file_size_limit) > 0 ? Number(b.file_size_limit) : MAX_FILE_SIZE);
    const upsert = method === 'PUT' || String(req.headers['x-upsert'] || '').toLowerCase() === 'true';
    const final = diskPath(config.storageRoot, bucket, key);

    const tmpDir = path.join(config.storageRoot, '.tmp');
    await mkdir(tmpDir, { recursive: true });
    tmp = path.join(tmpDir, randomUUID());

    let mimetype = '';
    let cacheControl = parseCacheControl(req.headers['cache-control']);
    let userMeta: unknown = undefined;
    let saved: { size: number; md5: string } | null = null;

    if ((req as any).isMultipart?.()) {
      for await (const part of (req as any).parts({ limits: { fileSize: limit + 1, files: 1, fields: 10 } })) {
        if (part.type === 'file') {
          if (saved) { part.file.resume(); continue; }
          mimetype = part.mimetype || '';
          saved = await saveStream(part.file, tmp, limit);
          if (part.file.truncated) throw new HttpErr(413, 'Payload too large', 'File vượt giới hạn');
        } else if (part.fieldname === 'cacheControl') cacheControl = parseCacheControl(part.value);
        else if (part.fieldname === 'metadata') { try { userMeta = JSON.parse(String(part.value)); } catch { /* bỏ qua */ } }
      }
      if (!saved) throw bad('Không thấy file trong form');
    } else {
      mimetype = String(req.headers['content-type'] || '');
      const body = req.body as any;
      if (body && typeof body.pipe === 'function') saved = await saveStream(body, tmp, limit);
      else throw bad('Thiếu nội dung file');
    }
    mimetype = mimetype.split(';')[0].trim().toLowerCase();
    if (!mimetype || mimetype === 'application/octet-stream' || mimetype === 'text/plain' && !/\.(txt|text)$/i.test(key)) {
      const guess = mimeFromName(key);
      if (guess !== 'application/octet-stream' || !mimetype) mimetype = guess;
    }
    const allow = Array.isArray(b.allowed_mime_types) && b.allowed_mime_types.length ? b.allowed_mime_types : DEFAULT_MIME_ALLOW[bucket];
    if (!mimeAllowed(mimetype, allow)) throw new HttpErr(415, 'invalid_mime_type', `Loại file ${mimetype} không được phép trong bucket ${bucket}`);

    const now = new Date().toISOString();
    const meta: Record<string, unknown> = {
      ...(userMeta && typeof userMeta === 'object' ? { userMetadata: userMeta } : {}),
      eTag: `"${saved.md5}"`, size: saved.size, mimetype, cacheControl,
      lastModified: now, contentLength: saved.size, httpStatusCode: 200,
    };
    const owner = who.kind === 'user' ? who.id : null;
    const tmpFile = tmp;
    const row = await runAs(who, async (c) => {
      const sql = upsert
        ? `insert into storage.objects (bucket_id, name, owner, metadata) values ($1,$2,$3,$4)
             on conflict (bucket_id, name)
             do update set owner = excluded.owner, metadata = excluded.metadata, updated_at = now() returning id`
        : `insert into storage.objects (bucket_id, name, owner, metadata) values ($1,$2,$3,$4) returning id`;
      const r = await c.query(sql, [bucket, key, owner, JSON.stringify(meta)]);
      if (!r.rows[0]) throw new HttpErr(403, 'Unauthorized', 'new row violates row-level security policy');
      await mkdir(path.dirname(final), { recursive: true });
      try { await rename(tmpFile, final); } catch (e: any) {
        if (['EISDIR', 'ENOTDIR', 'EEXIST', 'ENOTEMPTY'].includes(e?.code)) throw new HttpErr(409, 'Conflict', 'Đường dẫn trùng với một thư mục/file đã có');
        throw e;
      }
      return r.rows[0];
    });
    tmp = null;
    return reply.code(200).send({ Id: row.id, Key: `${bucket}/${key}` });
  } catch (e) {
    return sendErr(reply, e);
  } finally {
    if (tmp) await rm(tmp, { force: true }).catch(() => {});
  }
}

// ---------- Phục vụ file ----------
async function serveFile(req: FastifyRequest, reply: FastifyReply, bucket: string, key: string, meta: any, cache: string) {
  const file = diskPath(config.storageRoot, bucket, key);
  let st;
  try { st = await stat(file); } catch { throw notFound(); }
  if (!st.isFile()) throw notFound();
  const mime = (meta?.mimetype as string) || mimeFromName(key);
  const etag = (meta?.eTag as string) || `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const q = req.query as Record<string, string | undefined>;
  reply.header('Content-Type', mime);
  reply.header('ETag', etag);
  reply.header('Last-Modified', st.mtime.toUTCString());
  reply.header('Cache-Control', cache);
  reply.header('Accept-Ranges', 'bytes');
  reply.header('Content-Security-Policy', SANDBOX_CSP);
  reply.header('Cross-Origin-Resource-Policy', 'same-site');
  const fname = path.basename(key);
  if (q && 'download' in q) {
    const n = q.download || fname;
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(n)}`);
  } else if (ATTACH_MIME.test(mime)) {
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
  }
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').map((s) => s.trim()).includes(etag)) return reply.code(304).send();

  const range = req.headers.range;
  if (range && /^bytes=/.test(range) && !range.includes(',')) {
    const m = range.match(/^bytes=(\d*)-(\d*)$/);
    let start = NaN, end = NaN;
    if (m) {
      if (m[1] === '' && m[2] !== '') { start = Math.max(0, st.size - Number(m[2])); end = st.size - 1; }
      else if (m[1] !== '') { start = Number(m[1]); end = m[2] === '' ? st.size - 1 : Math.min(Number(m[2]), st.size - 1); }
    }
    if (!(start >= 0 && end >= start && start < st.size)) {
      reply.header('Content-Range', `bytes */${st.size}`);
      return reply.code(416).send();
    }
    reply.header('Content-Range', `bytes ${start}-${end}/${st.size}`);
    reply.header('Content-Length', String(end - start + 1));
    reply.code(206);
    return reply.send(req.method === 'HEAD' ? '' : createReadStream(file, { start, end }));
  }
  reply.header('Content-Length', String(st.size));
  return reply.send(req.method === 'HEAD' ? '' : createReadStream(file));
}

function cacheFrom(meta: any, isPublic: boolean): string {
  const cc = parseCacheControl(meta?.cacheControl);
  return `${isPublic ? 'public' : 'private'}, ${cc}`;
}

async function visibleObject(who: Principal, bucket: string, key: string) {
  const rows = await runAs(who, async (c) =>
    (await c.query(`select ${OBJ_COLS} from storage.objects where bucket_id = $1 and name = $2`, [bucket, key])).rows);
  if (!rows[0]) throw notFound();
  return rows[0];
}

// ---------- Liệt kê theo "thư mục" (giống storage.search của Supabase) ----------
async function listObjects(who: Principal, bucket: string, body: any) {
  const prefix = String(body?.prefix ?? '').replace(/^\/+|\/+$/g, '');
  if (prefix) normalizeKey(prefix);
  const limit = Math.max(1, Math.min(1000, Number(body?.limit) || 100));
  const offset = Math.max(0, Number(body?.offset) || 0);
  const search = String(body?.search ?? '').toLowerCase();
  const col = ['name', 'created_at', 'updated_at', 'last_accessed_at'].includes(body?.sortBy?.column) ? body.sortBy.column : 'name';
  const desc = String(body?.sortBy?.order || 'asc').toLowerCase() === 'desc';
  const base = prefix ? prefix + '/' : '';
  const like = base.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
  const rows = await runAs(who, async (c) =>
    (await c.query(`select ${OBJ_COLS} from storage.objects where bucket_id = $1 and name like $2 order by name`, [bucket, like])).rows);
  const folders = new Map<string, any>();
  const files: any[] = [];
  for (const r of rows) {
    const rest = String(r.name).slice(base.length);
    if (!rest) continue;
    const i = rest.indexOf('/');
    if (i >= 0) {
      const f = rest.slice(0, i);
      if (!folders.has(f)) folders.set(f, { name: f, id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null });
    } else {
      files.push({ ...toFileObject(r), name: rest });
    }
  }
  let all = [...folders.values(), ...files];
  if (search) all = all.filter((x) => x.name.toLowerCase().includes(search));
  all.sort((a, b) => {
    const av = a[col] == null ? '' : String(a[col] instanceof Date ? a[col].toISOString() : a[col]);
    const bv = b[col] == null ? '' : String(b[col] instanceof Date ? b[col].toISOString() : b[col]);
    const r = av < bv ? -1 : av > bv ? 1 : 0;
    return desc ? -r : r;
  });
  return all.slice(offset, offset + limit).map(({ bucket_id: _b, owner: _o, ...x }) => x);
}

async function deleteObjects(who: Principal, bucket: string, keys: string[]) {
  const rows = await runAs(who, async (c) =>
    (await c.query(`delete from storage.objects where bucket_id = $1 and name = any($2::text[]) returning ${OBJ_COLS}`, [bucket, keys])).rows);
  const bucketDir = path.resolve(config.storageRoot, bucket);
  for (const r of rows) {
    try {
      const f = diskPath(config.storageRoot, bucket, r.name);
      await unlink(f).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
      await pruneEmptyDirs(f, bucketDir);
    } catch { /* file mồ côi: không chặn việc xoá siêu dữ liệu */ }
  }
  return rows.map(toFileObject);
}

export async function storagePlugin(app: FastifyInstance) {
  // Body: để nguyên dạng stream (upload file thô bất kỳ content-type); JSON tự đọc; multipart qua plugin.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
  await app.register(multipart, { limits: { fileSize: MAX_FILE_SIZE + 1, files: 1 } });

  const P = '/storage/v1';

  // ----- Bucket (chỉ đọc) -----
  app.get(`${P}/bucket`, async (req, reply) => {
    try {
      const who = await principal(req);
      const rows = await runAs(who, async (c) => (await c.query('select to_jsonb(b) as b from storage.buckets b order by id')).rows);
      return rows.map((r) => r.b);
    } catch (e) { return sendErr(reply, e); }
  });
  app.get(`${P}/bucket/:id`, async (req, reply) => {
    try { return await getBucket((req.params as any).id); } catch (e) { return sendErr(reply, e); }
  });

  // ----- Liệt kê -----
  app.post(`${P}/object/list/:bucket`, async (req, reply) => {
    try {
      const bucket = bucketFrom(req, `${P}/object/list/`);
      await getBucket(bucket);
      const who = await principal(req);
      return await listObjects(who, bucket, await readJson(req));
    } catch (e) { return sendErr(reply, e); }
  });

  // ----- Signed URL -----
  app.post(`${P}/object/sign/:bucket`, async (req, reply) => {
    try {
      const bucket = bucketFrom(req, `${P}/object/sign/`);
      await getBucket(bucket);
      const who = await principal(req);
      const body = await readJson(req);
      const exp = Number(body?.expiresIn);
      if (!(exp > 0)) throw bad('expiresIn phải > 0');
      if (!Array.isArray(body?.paths)) throw bad('Thiếu paths');
      const out = [];
      for (const p of body.paths as unknown[]) {
        try {
          const key = normalizeKey(String(p));
          await visibleObject(who, bucket, key);
          const t = await signObjectUrl(bucket, key, exp);
          out.push({ error: null, path: p, signedURL: `/object/sign/${bucket}/${key}?token=${t}` });
        } catch { out.push({ error: 'Either the object does not exist or you do not have access to it', path: p, signedURL: null }); }
      }
      return out;
    } catch (e) { return sendErr(reply, e); }
  });
  app.post(`${P}/object/sign/:bucket/*`, async (req, reply) => {
    try {
      const { bucket, key } = keyFrom(req, `${P}/object/sign/`);
      await getBucket(bucket);
      const who = await principal(req);
      const body = await readJson(req);
      const exp = Number(body?.expiresIn);
      if (!(exp > 0)) throw bad('expiresIn phải > 0');
      await visibleObject(who, bucket, key);
      const t = await signObjectUrl(bucket, key, exp);
      return { signedURL: `/object/sign/${bucket}/${key}?token=${t}` };
    } catch (e) { return sendErr(reply, e); }
  });
  app.get(`${P}/object/sign/:bucket/*`, async (req, reply) => {
    try {
      const { bucket, key } = keyFrom(req, `${P}/object/sign/`);
      const token = String((req.query as any)?.token || '');
      if (!token || !(await verifyObjectToken(token, bucket, key))) throw new HttpErr(400, 'InvalidSignature', 'Chữ ký không hợp lệ hoặc đã hết hạn');
      const r = await pool.query(`select ${OBJ_COLS} from storage.objects where bucket_id = $1 and name = $2`, [bucket, key]);
      if (!r.rows[0]) throw notFound();
      return await serveFile(req, reply, bucket, key, r.rows[0].metadata, cacheFrom(r.rows[0].metadata, false));
    } catch (e) { return sendErr(reply, e); }
  });

  // ----- Đọc công khai: chỉ bucket public -----
  app.get(`${P}/object/public/:bucket/*`, async (req, reply) => {
    try {
      const { bucket, key } = keyFrom(req, `${P}/object/public/`);
      const b = await getBucket(bucket);
      if (!b.public) throw notFound();
      const r = await pool.query(`select ${OBJ_COLS} from storage.objects where bucket_id = $1 and name = $2`, [bucket, key]);
      if (!r.rows[0]) throw notFound();
      return await serveFile(req, reply, bucket, key, r.rows[0].metadata, cacheFrom(r.rows[0].metadata, true));
    } catch (e) { return sendErr(reply, e); }
  });

  // ----- Đọc có xác thực: policy SELECT quyết định -----
  const authedGet = (prefix: string) => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const { bucket, key } = keyFrom(req, prefix);
      await getBucket(bucket);
      const who = await principal(req);
      const row = await visibleObject(who, bucket, key);
      return await serveFile(req, reply, bucket, key, row.metadata, cacheFrom(row.metadata, false));
    } catch (e) { return sendErr(reply, e); }
  };
  app.get(`${P}/object/authenticated/:bucket/*`, authedGet(`${P}/object/authenticated/`));
  app.get(`${P}/object/info/:bucket/*`, async (req, reply) => {
    try {
      let prefix = `${P}/object/info/`;
      if (req.url.startsWith(prefix + 'public/')) prefix += 'public/';
      else if (req.url.startsWith(prefix + 'authenticated/')) prefix += 'authenticated/';
      const { bucket, key } = keyFrom(req, prefix);
      await getBucket(bucket);
      const r = await visibleObject(await principal(req), bucket, key);
      const m = r.metadata || {};
      return { id: r.id, name: r.name, bucket_id: r.bucket_id, version: null, size: m.size, content_type: m.mimetype,
        cache_control: m.cacheControl, etag: m.eTag, metadata: {}, last_modified: m.lastModified,
        created_at: r.created_at, updated_at: r.updated_at };
    } catch (e) { return sendErr(reply, e); }
  });
  app.get(`${P}/object/:bucket/*`, authedGet(`${P}/object/`));

  // ----- Ghi -----
  const up = { bodyLimit: MAX_FILE_SIZE + 1024 * 1024 };
  app.post(`${P}/object/:bucket/*`, up, (req, reply) => handleUpload(req, reply, 'POST'));
  app.put(`${P}/object/:bucket/*`, up, (req, reply) => handleUpload(req, reply, 'PUT'));

  // ----- Xoá -----
  app.delete(`${P}/object/:bucket`, async (req, reply) => {
    try {
      const bucket = bucketFrom(req, `${P}/object/`);
      await getBucket(bucket);
      const body = await readJson(req);
      if (!Array.isArray(body?.prefixes)) throw bad('Thiếu prefixes');
      const keys = (body.prefixes as unknown[]).map((p) => normalizeKey(String(p)));
      return await deleteObjects(await principal(req), bucket, keys);
    } catch (e) { return sendErr(reply, e); }
  });
  app.delete(`${P}/object/:bucket/*`, async (req, reply) => {
    try {
      const { bucket, key } = keyFrom(req, `${P}/object/`);
      await getBucket(bucket);
      const rows = await deleteObjects(await principal(req), bucket, [key]);
      if (!rows.length) throw notFound();
      return { message: 'Successfully deleted' };
    } catch (e) { return sendErr(reply, e); }
  });

  // Còn lại (move/copy/upload signed/render…): chưa hỗ trợ
  app.all(`${P}/*`, async (_req, reply) =>
    reply.code(404).send({ statusCode: '404', error: 'not_found', message: 'Storage route not supported' }));
}
