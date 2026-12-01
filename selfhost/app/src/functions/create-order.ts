// create-order — Tạo đơn hàng THẬT + sinh mã VietQR động (port 1:1 từ supabase/functions/create-order).
// Giá luôn đọc lại từ DB, không tin số tiền trình duyệt gửi.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { one, q } from '../lib/db.js';
import { CORS_GET_POST as cors, header, jsonBody, sendJson, sendOptionsOk } from './http.js';
import {
  addVat, applyCoupon, computeItems, genOrderCode, normalizeReqItems, vietQrUrl,
  type Discount, type ProductRow, type ReqItem,
} from './pricing.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROD_COLS = 'id,slug,name,type::text as type,price,hard_price,ship_fee,published';

async function findProduct(it: ReqItem): Promise<ProductRow | null> {
  if (it.product_id) {
    // PostgREST cũ trả lỗi (→ null) khi id không phải uuid; pg sẽ ném lỗi nên kiểm trước.
    if (!UUID_RE.test(String(it.product_id))) return null;
    return one<ProductRow>(`select ${PROD_COLS} from products where id = $1 limit 1`, [String(it.product_id)]);
  }
  return one<ProductRow>(`select ${PROD_COLS} from products where slug = $1 limit 1`, [String(it.slug)]);
}

export type BankInfo = { bank?: string; account_no?: string; account_name?: string };
export async function loadBankInfo(): Promise<BankInfo> {
  const row = await one<{ value: any }>(`select value from settings where key = 'bank_info'`);
  return (row?.value || {}) as BankInfo;
}

export async function createOrderHandler(req: FastifyRequest, reply: FastifyReply) {
  if (req.method === 'OPTIONS') return sendOptionsOk(reply, cors);
  if (req.method !== 'POST') return sendJson(reply, { error: 'method' }, 405, cors);

  try {
    const body = jsonBody(req);
    const { name = '', email = '', phone = '', address = '', source = '' } = body;
    const channel = (String(source || 'web').trim() || 'web').slice(0, 120);
    // Dữ liệu đối sánh Facebook (để webhook gửi Purchase qua Conversions API)
    const fbp = String(body.fbp || '').slice(0, 200) || null;
    const fbc = String(body.fbc || '').slice(0, 300) || null;
    const event_source_url = String(body.event_source_url || '').slice(0, 400) || null;
    const client_ua = header(req, 'user-agent').slice(0, 400) || null;
    const client_ip = header(req, 'x-forwarded-for').split(',')[0].trim().slice(0, 64) || null;
    // Tên Zalo + yêu cầu xuất hóa đơn VAT
    const zalo_name = String(body.zalo_name || '').slice(0, 120) || null;
    const want_invoice = !!body.want_invoice;
    const invoice_info = (want_invoice && body.invoice && typeof body.invoice === 'object')
      ? {
        company: String(body.invoice.company || '').slice(0, 200),
        tax: String(body.invoice.tax || '').slice(0, 40),
        address: String(body.invoice.address || '').slice(0, 300),
        email: String(body.invoice.email || '').slice(0, 160),
      }
      : null;

    const mail = String(email).trim().toLowerCase();
    if (!mail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) {
      return sendJson(reply, { error: 'email_invalid', message: 'Email không hợp lệ.' }, 400, cors);
    }

    // 1) + 2) Danh sách món + GIÁ THẬT từ DB
    const reqItems = normalizeReqItems(body);
    const prods: Array<ProductRow | null> = [];
    for (const it of reqItems) prods.push(await findProduct(it));
    const { itemsOut, baseAmount, ship, hasHard } = computeItems(reqItems, prods);
    if (!itemsOut.length) return sendJson(reply, { error: 'product_not_found', message: 'Không có sản phẩm hợp lệ.' }, 404, cors);

    // 2b) Mã giảm giá (kiểm tra phía máy chủ)
    let dc: Discount | null = null;
    const couponCode = String(body.coupon || '').trim().toUpperCase();
    if (couponCode) dc = await one<Discount>(`select * from discounts where code = $1`, [couponCode]);
    const { amount: afterDiscount, discount, applied: appliedCoupon } = couponCode
      ? applyCoupon(baseAmount, dc)
      : { amount: baseAmount, discount: 0, applied: null };

    // 2c) VAT 8% sau giảm giá
    const { net_amount, vat, amount, vat_rate } = addVat(afterDiscount);

    // 3) Ngân hàng nhận tiền (settings.bank_info)
    const bank = await loadBankInfo();
    if (!bank.bank || !bank.account_no) {
      return sendJson(reply, { error: 'bank_not_configured', message: 'Chưa cấu hình tài khoản ngân hàng nhận tiền.' }, 503, cors);
    }

    // 4) Mã đơn duy nhất rồi insert đơn 'pending' (trùng mã → thử lại, tối đa 5 lần)
    let order: { id: string; code: string; amount: number } | null = null;
    for (let i = 0; i < 5 && !order; i++) {
      const code = genOrderCode();
      try {
        const rows = await q<{ id: string; code: string; amount: number }>(
          `insert into orders (code, product_id, customer_name, customer_email, customer_phone, shipping_address,
             variant, amount, ship_fee, items, status, source, channel,
             fbp, fbc, client_ua, client_ip, event_source_url, zalo_name, want_invoice, invoice_info)
           values ($1,$2,$3,$4,$5,$6,$7::order_variant,$8,$9,$10::jsonb,'pending','auto',$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb)
           returning id, code, amount`,
          [code, itemsOut[0].product_id, name || null, mail, phone || null, hasHard ? (address || null) : null,
            itemsOut[0].variant, amount, ship, JSON.stringify(itemsOut), channel,
            fbp, fbc, client_ua, client_ip, event_source_url, zalo_name, want_invoice,
            invoice_info ? JSON.stringify(invoice_info) : null],
        );
        order = rows[0];
      } catch (e: any) {
        if (!String(e?.message || '').includes('duplicate')) {
          return sendJson(reply, { error: 'insert_failed', message: e?.message }, 500, cors);
        }
      }
    }
    if (!order) return sendJson(reply, { error: 'code_clash' }, 500, cors);

    // 4b) Tăng lượt dùng mã — nguyên tử (không ghi đè khi 2 đơn cùng lúc)
    if (appliedCoupon) await q(`update discounts set used_count = used_count + 1 where id = $1`, [appliedCoupon.id]);

    // 5) Ảnh VietQR động
    const qr_url = vietQrUrl(bank, order.amount, order.code);

    return sendJson(reply, {
      ok: true,
      code: order.code,
      amount: order.amount,
      qr_url,
      bank: { bank: bank.bank, account_no: bank.account_no, account_name: bank.account_name || 'ZIZI CHINESE' },
      product: { name: itemsOut.length > 1 ? (itemsOut[0].name + ' +' + (itemsOut.length - 1) + ' món') : itemsOut[0].name, type: itemsOut[0].type },
      items: itemsOut.map((i) => ({ name: i.name, price: i.price, variant: i.variant })),
      base_amount: baseAmount,
      discount,
      net_amount,
      vat,
      vat_rate,
      coupon: appliedCoupon ? { code: appliedCoupon.code, kind: appliedCoupon.kind, value: appliedCoupon.value } : null,
    }, 200, cors);
  } catch (e) {
    return sendJson(reply, { error: 'server', message: String(e) }, 500, cors);
  }
}
