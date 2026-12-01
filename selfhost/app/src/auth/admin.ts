// HỢP ĐỒNG giữa module auth và module functions (thay supabase.auth.admin.*).
// Subagent AUTH triển khai thân hàm; subagent FUNCTIONS chỉ gọi, không sửa chữ ký.
import {
  createOneTimeToken, getUserByEmail, hashPassword, insertUser, tx, verifyLink,
  INVITE_TTL_S, RECOVERY_TTL_S, type DbUser,
} from './service.js';
import { EMAIL_RX, normEmail } from './util.js';

export type AdminUser = { id: string; email: string | null; user_metadata: Record<string, unknown> };

const toAdmin = (u: DbUser): AdminUser => ({ id: u.id, email: u.email, user_metadata: u.raw_user_meta_data ?? {} });
const isUniqueViolation = (e: any) => e && e.code === '23505';

/** Tạo user (giống auth.admin.createUser). Email đã tồn tại → { error: 'email_exists' }. Trigger tạo profiles chạy như cũ. */
export async function adminCreateUser(opts: { email: string; password?: string; emailConfirm?: boolean; userMetadata?: Record<string, unknown> }): Promise<{ user: AdminUser } | { error: string }> {
  const email = normEmail(opts.email);
  if (!EMAIL_RX.test(email)) return { error: 'email_invalid' };
  if (opts.password !== undefined && (typeof opts.password !== 'string' || opts.password.length < 6)) return { error: 'weak_password' };
  try {
    const user = await tx(async (c) => {
      if (await getUserByEmail(email, c)) return null;
      return insertUser(c, {
        email,
        passwordHash: opts.password ? await hashPassword(opts.password) : null,
        confirmed: !!opts.emailConfirm,
        userMeta: opts.userMetadata ?? {},
      });
    });
    return user ? { user: toAdmin(user) } : { error: 'email_exists' };
  } catch (e) {
    if (isUniqueViolation(e)) return { error: 'email_exists' };
    throw e;
  }
}

/** Tìm user theo email (không phân biệt hoa thường). */
export async function findUserByEmail(email: string): Promise<AdminUser | null> {
  const e = normEmail(email);
  if (!e) return null;
  const u = await getUserByEmail(e);
  return u ? toAdmin(u) : null;
}

/** Tạo link đặt lại mật khẩu (giống auth.admin.generateLink type=recovery). Không có user → null. */
export async function generateRecoveryLink(email: string, redirectTo: string): Promise<string | null> {
  const u = await getUserByEmail(normEmail(email));
  if (!u) return null;
  const t = await createOneTimeToken(u.id, 'recovery', RECOVERY_TTL_S);
  return verifyLink(t, 'recovery', redirectTo);
}

/** Mời user mới (giống inviteUserByEmail): tạo user chưa có mật khẩu, trả link đặt mật khẩu (KHÔNG tự gửi mail). */
export async function inviteUser(email: string, redirectTo: string): Promise<{ user: AdminUser; link: string } | { error: string }> {
  const e = normEmail(email);
  if (!EMAIL_RX.test(e)) return { error: 'email_invalid' };
  try {
    const out = await tx(async (c) => {
      if (await getUserByEmail(e, c)) return null;
      const u = await insertUser(c, {
        email: e, passwordHash: null, confirmed: true,
        appMeta: { provider: 'email', providers: ['email'] },
      });
      const t = await createOneTimeToken(u.id, 'invite', INVITE_TTL_S, c);
      return { user: toAdmin(u), link: verifyLink(t, 'invite', redirectTo) };
    });
    return out ?? { error: 'email_exists' };
  } catch (err) {
    if (isUniqueViolation(err)) return { error: 'email_exists' };
    throw err;
  }
}
