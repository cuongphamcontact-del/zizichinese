import pg from 'pg';
import { config } from '../config.js';

// Pool quyền chủ DB: tương đương service_role của Supabase (bỏ qua RLS).
// CHỈ dùng trong code máy chủ đã tự kiểm quyền (functions, auth, storage).
export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export async function q<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await pool.query(text, params as any[]);
  return r.rows as T[];
}
export async function one<T = any>(text: string, params: unknown[] = []): Promise<T | null> {
  const rows = await q<T>(text, params);
  return rows[0] ?? null;
}

// Chạy truy vấn DƯỚI QUYỀN một user (áp RLS y như PostgREST): dùng khi cần is_admin()/policy.
export async function asUser<T>(userId: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const role = userId ? 'authenticated' : 'anon';
    const claims = JSON.stringify(userId ? { sub: userId, role } : { role });
    await c.query(`select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [claims, userId || '']);
    await c.query(`set local role ${role}`);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
