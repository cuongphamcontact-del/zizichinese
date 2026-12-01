// Thay thế 5 Supabase Edge Function — cùng đường dẫn /functions/v1/<tên> và cùng hợp đồng request/response.
import type { FastifyInstance } from 'fastify';
import { createOrderHandler } from './create-order.js';
import { orderStatusHandler } from './order-status.js';
import { sepayWebhookHandler } from './sepay-webhook.js';
import { forgotPasswordHandler } from './forgot-password.js';
import { staffInviteHandler } from './staff-invite.js';

export { fulfillOrder } from './fulfill.js';

const ALL = ['GET', 'POST', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'] as const;

export async function functionsPlugin(app: FastifyInstance) {
  // Plugin đóng gói (không fastify-plugin) → parser riêng cho scope này: nhận body thô dạng chuỗi,
  // handler tự JSON.parse và bỏ qua lỗi (giống `await req.json().catch(() => ({}))` của bản Deno).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  const route = (url: string, handler: (req: any, reply: any) => Promise<unknown>) =>
    app.route({ method: [...ALL], url, handler });

  route('/functions/v1/create-order', createOrderHandler);
  route('/functions/v1/order-status', orderStatusHandler);
  route('/functions/v1/sepay-webhook', sepayWebhookHandler);
  route('/api/webhooks/sepay', sepayWebhookHandler);
  route('/functions/v1/forgot-password', forgotPasswordHandler);
  route('/functions/v1/staff-invite', staffInviteHandler);

  // Hàm không tồn tại → 404 JSON (Supabase trả 404 tương tự)
  app.all('/functions/v1/*', async (_req, reply) => reply.code(404).send({ error: 'function_not_found' }));
}
