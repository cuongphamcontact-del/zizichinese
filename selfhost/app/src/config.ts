// Cấu hình đọc từ biến môi trường (file .env trên server). Không bao giờ hard-code bí mật.
function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Thiếu biến môi trường bắt buộc: ${name}`);
  return v;
}
const isTest = process.env.NODE_ENV === 'test';

export const config = {
  port: Number(process.env.PORT || 6000),
  host: process.env.HOST || '0.0.0.0',
  siteUrl: (process.env.SITE_URL || 'http://localhost:6000').replace(/\/$/, ''),
  databaseUrl: req('DATABASE_URL'),               // kết nối quyền chủ (bỏ qua RLS) cho functions/auth
  postgrestUrl: process.env.POSTGREST_URL || 'http://rest:3000',
  jwtSecret: req('JWT_SECRET'),                   // dùng chung với PostgREST (PGRST_JWT_SECRET), >= 32 ký tự
  jwtExpSeconds: Number(process.env.JWT_EXP || 3600),
  webRoot: process.env.WEB_ROOT || '/srv/web',
  storageRoot: process.env.STORAGE_ROOT || '/data/storage',
  // Thanh toán / email / tracking — giữ nguyên tên biến như Edge Function cũ
  sepayWebhookKey: process.env.SEPAY_WEBHOOK_API_KEY || '',
  resendKey: process.env.RESEND_API_KEY || '',
  resendApiUrl: process.env.RESEND_API_URL || 'https://api.resend.com/emails',
  mailFrom: process.env.MAIL_FROM || 'ZiZi Chinese <onboarding@resend.dev>',
  fbPixelId: process.env.FB_PIXEL_ID || '',
  fbCapiToken: process.env.FB_CAPI_TOKEN || '',
  fbGraphUrl: process.env.FB_GRAPH_URL || 'https://graph.facebook.com',
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  isTest,
  isProd: process.env.NODE_ENV === 'production',
};
