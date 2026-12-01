// Gửi sự kiện Purchase về Facebook qua Conversions API (port 1:1 từ sepay-webhook).
import { createHash } from 'node:crypto';
import { config } from '../config.js';

export type CapiOrder = {
  code: string; amount: number | null; customer_email: string | null;
  fbp?: string | null; fbc?: string | null; client_ip?: string | null; client_ua?: string | null; event_source_url?: string | null;
};

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function buildCapiEvent(order: CapiOrder, nowSec = Math.floor(Date.now() / 1000)) {
  const ud: Record<string, unknown> = {};
  const email = String(order.customer_email || '').trim().toLowerCase();
  if (email) ud.em = [sha256(email)];
  if (order.fbp) ud.fbp = order.fbp;
  if (order.fbc) ud.fbc = order.fbc;
  if (order.client_ip) ud.client_ip_address = order.client_ip;
  if (order.client_ua) ud.client_user_agent = order.client_ua;
  return {
    event_name: 'Purchase',
    event_time: nowSec,
    event_id: order.code,                         // chống trùng với pixel trình duyệt
    action_source: 'website',
    event_source_url: order.event_source_url || config.siteUrl,
    user_data: ud,
    custom_data: { currency: 'VND', value: Number(order.amount || 0), content_type: 'product' },
  };
}

export async function sendCapiPurchase(order: CapiOrder, log: (m: string) => void) {
  const PIXEL = config.fbPixelId;
  const TOKEN = config.fbCapiToken;
  if (!PIXEL || !TOKEN) { log('capi_skip:no_config'); return; }
  try {
    const ev = buildCapiEvent(order);
    const r = await fetch(`${config.fbGraphUrl.replace(/\/$/, '')}/v21.0/${PIXEL}/events?access_token=${encodeURIComponent(TOKEN)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: [ev] }),
      signal: AbortSignal.timeout(15000),
    });
    log('capi:' + r.status + ':' + (await r.text().catch(() => '')).slice(0, 180));
  } catch (e) {
    log('capi_err:' + String(e).slice(0, 140));
  }
}
