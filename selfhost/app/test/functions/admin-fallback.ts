// Bọc src/auth/admin.ts: gọi bản thật; nếu còn ném 'not_implemented' (module auth đang được làm song song)
// thì dùng bản giả tối giản ghi thẳng vào auth.users (trigger tạo profiles chạy như thật).
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';

export const fallbackUsed = new Set<string>();

type Admin = typeof import('../../src/auth/admin.js');

export function wrapAdmin(real: Admin): Admin {
  const dbp = import('../../src/lib/db.js');
  const isNI = (e: unknown) => String((e as Error)?.message || e).includes('not_implemented');

  const fake = {
    async adminCreateUser(o: Parameters<Admin['adminCreateUser']>[0]) {
      const { one } = await dbp;
      const ex = await one(`select id from auth.users where lower(email) = lower($1)`, [o.email]);
      if (ex) return { error: 'email_exists' };
      const u = await one<{ id: string; email: string }>(
        `insert into auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data)
         values (lower($1), $2, case when $3 then now() end, $4::jsonb) returning id, email`,
        [o.email, o.password ? bcrypt.hashSync(o.password, 8) : null, !!o.emailConfirm, JSON.stringify(o.userMetadata || {})]);
      return { user: { id: u!.id, email: u!.email, user_metadata: o.userMetadata || {} } };
    },
    async findUserByEmail(email: string) {
      const { one } = await dbp;
      const u = await one<{ id: string; email: string; m: any }>(`select id, email, raw_user_meta_data m from auth.users where lower(email) = lower($1)`, [email]);
      return u ? { id: u.id, email: u.email, user_metadata: u.m || {} } : null;
    },
    async generateRecoveryLink(email: string, redirectTo: string) {
      const u = await fake.findUserByEmail(email);
      return u ? `${redirectTo}/#access_token=fake-${randomBytes(8).toString('hex')}&type=recovery` : null;
    },
    async inviteUser(email: string, redirectTo: string) {
      const c = await fake.adminCreateUser({ email });
      if ('error' in c) return c;
      return { user: c.user, link: `${redirectTo}/#access_token=fake-${randomBytes(8).toString('hex')}&type=invite` };
    },
  };

  const wrap = <K extends keyof typeof fake>(k: K) => (async (...args: any[]) => {
    try { return await (real[k] as any)(...args); }
    catch (e) {
      if (!isNI(e)) throw e;
      fallbackUsed.add(k);
      return (fake[k] as any)(...args);
    }
  }) as any;

  return {
    ...real,
    adminCreateUser: wrap('adminCreateUser'),
    findUserByEmail: wrap('findUserByEmail'),
    generateRecoveryLink: wrap('generateRecoveryLink'),
    inviteUser: wrap('inviteUser'),
  };
}
