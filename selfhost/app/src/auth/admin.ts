// HỢP ĐỒNG giữa module auth và module functions (thay supabase.auth.admin.*).
// Subagent AUTH triển khai thân hàm; subagent FUNCTIONS chỉ gọi, không sửa chữ ký.
export type AdminUser = { id: string; email: string | null; user_metadata: Record<string, unknown> };

/** Tạo user (giống auth.admin.createUser). Email đã tồn tại → { error: 'email_exists' }. Trigger tạo profiles chạy như cũ. */
export async function adminCreateUser(_opts: { email: string; password?: string; emailConfirm?: boolean; userMetadata?: Record<string, unknown> }): Promise<{ user: AdminUser } | { error: string }> {
  throw new Error('not_implemented');
}
/** Tìm user theo email (không phân biệt hoa thường). */
export async function findUserByEmail(_email: string): Promise<AdminUser | null> {
  throw new Error('not_implemented');
}
/** Tạo link đặt lại mật khẩu (giống auth.admin.generateLink type=recovery). Không có user → null. */
export async function generateRecoveryLink(_email: string, _redirectTo: string): Promise<string | null> {
  throw new Error('not_implemented');
}
/** Mời user mới (giống inviteUserByEmail): tạo user chưa có mật khẩu, trả link đặt mật khẩu (KHÔNG tự gửi mail). */
export async function inviteUser(_email: string, _redirectTo: string): Promise<{ user: AdminUser; link: string } | { error: string }> {
  throw new Error('not_implemented');
}
