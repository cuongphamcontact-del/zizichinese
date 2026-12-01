// Logic giá / mã đơn THUẦN (không đụng DB) — chép 1:1 từ supabase/functions/create-order
// và sepay-webhook để kiểm thử đơn vị.
import { randomInt } from 'node:crypto';

export type ReqItem = { slug?: any; product_id?: any; variant: any; schedule: string };
export type ProductRow = {
  id: string; slug: string; name: string; type: 'video' | 'live' | 'doc' | string;
  price: number | null; hard_price: number | null; ship_fee: number | null; published: boolean | null;
};
export type OrderItem = {
  product_id: string; name: string; variant: 'course' | 'soft' | 'hard'; price: number; type: string; schedule: string;
};
export type Discount = {
  id: string; code: string; kind: string; value: number | null; min_amount: number | null;
  max_uses: number | null; used_count: number; expires_at: string | Date | null; active: boolean | null;
};

export const VAT_RATE = 0.08;
export const MAX_ITEMS = 20;

/** Bước 1: chuẩn hoá danh sách món (ưu tiên body.items = giỏ hàng, không có → 1 món), tối đa 20. */
export function normalizeReqItems(body: any): ReqItem[] {
  let reqItems: ReqItem[];
  if (Array.isArray(body.items) && body.items.length) {
    reqItems = body.items.map((it: any) => ({ slug: it.slug, product_id: it.product_id, variant: it.variant || 'course', schedule: String(it.schedule || '').slice(0, 40) }));
  } else {
    reqItems = [{ slug: body.slug, product_id: body.product_id, variant: body.variant || 'course', schedule: String(body.schedule || '').slice(0, 40) }];
  }
  if (reqItems.length > MAX_ITEMS) reqItems = reqItems.slice(0, MAX_ITEMS);
  return reqItems;
}

/** Bước 2: tính giá THẬT từ sản phẩm trong DB. prods[i] = sản phẩm tìm được cho reqItems[i] (hoặc null). */
export function computeItems(reqItems: ReqItem[], prods: Array<ProductRow | null | undefined>) {
  let baseAmount = 0;
  let ship = 0;
  const itemsOut: OrderItem[] = [];
  reqItems.forEach((it, idx) => {
    const prod = prods[idx];
    if (!prod || prod.published === false) return;
    let vr: OrderItem['variant'] = 'course', amt = prod.price || 0;
    if (prod.type === 'doc') {
      if (it.variant === 'hard') { vr = 'hard'; amt = (prod.hard_price || prod.price || 0) + (prod.ship_fee || 0); ship += prod.ship_fee || 0; }
      else { vr = 'soft'; amt = prod.price || 0; }
    }
    baseAmount += amt;
    itemsOut.push({ product_id: prod.id, name: prod.name, variant: vr, price: amt, type: prod.type, schedule: prod.type === 'live' ? (it.schedule || '') : '' });
  });
  return { itemsOut, baseAmount, ship, hasHard: itemsOut.some((i) => i.variant === 'hard') };
}

/** Bước 2b: áp mã giảm giá. Mã sai/hết hạn/hết lượt/chưa đạt tối thiểu → bỏ qua (không báo lỗi). */
export function applyCoupon(baseAmount: number, dc: Discount | null | undefined, now = Date.now()) {
  let amount = baseAmount;
  let discount = 0;
  let applied: Discount | null = null;
  if (!dc || dc.active === false) { /* bỏ qua: mã sai */ }
  else if (dc.expires_at && new Date(dc.expires_at).getTime() < now) { /* hết hạn */ }
  else if (dc.max_uses != null && dc.used_count >= dc.max_uses) { /* hết lượt */ }
  else if ((dc.min_amount || 0) > baseAmount) { /* chưa đạt đơn tối thiểu */ }
  else {
    discount = dc.kind === 'amount' ? (dc.value || 0) : Math.round(baseAmount * (dc.value || 0) / 100);
    if (discount > baseAmount) discount = baseAmount;
    amount = Math.max(0, baseAmount - discount);
    applied = dc;
  }
  return { amount, discount, applied };
}

/** Bước 2c: cộng VAT 8% sau giảm giá. */
export function addVat(netAmount: number) {
  const vat = Math.round(netAmount * VAT_RATE);
  return { net_amount: netAmount, vat, amount: netAmount + vat, vat_rate: VAT_RATE };
}

const CODE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** Mã đơn 'ZIZI' + 6 ký tự [0-9A-Z] (crypto thay Math.random). */
export function genOrderCode() {
  let s = 'ZIZI';
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return s;
}

/** Mật khẩu học viên cùng định dạng bản cũ: 'Zi' + A + a a + d d + a + d d (crypto thay Math.random). */
export function genPassword() {
  const a = 'abcdefghijkmnpqrstuvwxyz';
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const d = '23456789';
  const pick = (s: string) => s[randomInt(s.length)];
  return 'Zi' + pick(A) + pick(a) + pick(a) + pick(d) + pick(d) + pick(a) + pick(d) + pick(d);
}

/** Tìm mã đơn trong payload SePay: ưu tiên field 'code', sau đó regex trong nội dung. '' = không có. */
export function extractOrderCode(payload: any, content: string) {
  let orderCode = String(payload.code || '').toUpperCase().trim();
  if (!/^ZIZI[A-Z0-9]{4,8}$/.test(orderCode)) {
    const m = content.toUpperCase().match(/ZIZI[A-Z0-9]{4,8}/);
    orderCode = m ? m[0] : '';
  }
  return orderCode;
}

/** Tên khoá trong email: theo items, không có tên → null (gọi DB lấy tên sản phẩm). */
export function courseNameFromItems(items: Array<{ name?: string | null }>): string | null {
  const names = items.map((i) => i.name).filter(Boolean) as string[];
  if (!names.length) return null;
  return names.length > 1 ? (names[0] + ` +${names.length - 1} khoá khác`) : names[0];
}

export function vietQrUrl(bank: { bank?: string; account_no?: string; account_name?: string }, amount: number, code: string) {
  const acctName = encodeURIComponent(bank.account_name || 'ZIZI CHINESE');
  return `https://img.vietqr.io/image/${bank.bank}-${bank.account_no}-compact2.png` +
    `?amount=${amount}&addInfo=${code}&accountName=${acctName}`;
}
