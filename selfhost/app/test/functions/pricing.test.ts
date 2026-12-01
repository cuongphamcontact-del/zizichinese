import { describe, expect, it } from 'vitest';
import {
  addVat, applyCoupon, computeItems, courseNameFromItems, extractOrderCode, genOrderCode, genPassword,
  normalizeReqItems, vietQrUrl, type Discount, type ProductRow,
} from '../../src/functions/pricing.js';

const video: ProductRow = { id: 'v1', slug: 'hsk1', name: 'HSK1', type: 'video', price: 499000, hard_price: null, ship_fee: null, published: true };
const live: ProductRow = { id: 'l1', slug: 'live', name: 'Live', type: 'live', price: 1200000, hard_price: null, ship_fee: null, published: true };
const doc: ProductRow = { id: 'd1', slug: 'doc', name: 'Sách', type: 'doc', price: 99000, hard_price: 189000, ship_fee: 30000, published: true };
const dc = (o: Partial<Discount>): Discount => ({ id: 'c', code: 'X', kind: 'percent', value: 10, min_amount: 0, max_uses: null, used_count: 0, expires_at: null, active: true, ...o });

describe('normalizeReqItems', () => {
  it('single item from body', () => {
    expect(normalizeReqItems({ slug: 'hsk1' })).toEqual([{ slug: 'hsk1', product_id: undefined, variant: 'course', schedule: '' }]);
  });
  it('cart items, max 20, schedule trimmed to 40', () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ slug: 's' + i, variant: 'hard', schedule: 'x'.repeat(50) }));
    const r = normalizeReqItems({ items, slug: 'ignored' });
    expect(r).toHaveLength(20);
    expect(r[0]).toEqual({ slug: 's0', product_id: undefined, variant: 'hard', schedule: 'x'.repeat(40) });
  });
  it('empty items array falls back to single', () => {
    expect(normalizeReqItems({ items: [], product_id: 'p' })[0].product_id).toBe('p');
  });
});

describe('computeItems', () => {
  it('single video item', () => {
    const r = computeItems(normalizeReqItems({ slug: 'hsk1' }), [video]);
    expect(r.baseAmount).toBe(499000);
    expect(r.ship).toBe(0);
    expect(r.itemsOut).toEqual([{ product_id: 'v1', name: 'HSK1', variant: 'course', price: 499000, type: 'video', schedule: '' }]);
  });
  it('cart with doc hard + ship, doc soft, live schedule, skips missing/unpublished', () => {
    const req = normalizeReqItems({ items: [
      { slug: 'doc', variant: 'hard' }, { slug: 'doc' }, { slug: 'live', schedule: 'T3-T5 20h' },
      { slug: 'nope' }, { slug: 'hidden' }, { slug: 'hsk1', schedule: 'bỏ qua' },
    ] });
    const r = computeItems(req, [doc, doc, live, null, { ...video, published: false }, video]);
    expect(r.itemsOut.map((i) => [i.variant, i.price, i.schedule])).toEqual([
      ['hard', 189000 + 30000, ''], ['soft', 99000, ''], ['course', 1200000, 'T3-T5 20h'], ['course', 499000, ''],
    ]);
    expect(r.baseAmount).toBe(219000 + 99000 + 1200000 + 499000);
    expect(r.ship).toBe(30000);
    expect(r.hasHard).toBe(true);
  });
  it('doc hard without hard_price uses price', () => {
    const r = computeItems(normalizeReqItems({ slug: 'doc', variant: 'hard' }), [{ ...doc, hard_price: null, ship_fee: null }]);
    expect(r.baseAmount).toBe(99000);
  });
});

describe('applyCoupon', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  it('percent rounds', () => {
    expect(applyCoupon(499000, dc({ value: 15 }), now)).toMatchObject({ discount: 74850, amount: 424150 });
    expect(applyCoupon(99999, dc({ value: 10 }), now).discount).toBe(10000);
  });
  it('amount, capped at base', () => {
    expect(applyCoupon(499000, dc({ kind: 'amount', value: 50000 }), now)).toMatchObject({ discount: 50000, amount: 449000 });
    expect(applyCoupon(30000, dc({ kind: 'amount', value: 50000 }), now)).toMatchObject({ discount: 30000, amount: 0 });
  });
  it('rejects inactive / expired / max_uses / min_amount / missing', () => {
    expect(applyCoupon(100, null, now)).toEqual({ amount: 100, discount: 0, applied: null });
    expect(applyCoupon(100, dc({ active: false }), now).applied).toBeNull();
    expect(applyCoupon(100, dc({ expires_at: '2026-11-30T00:00:00Z' }), now).applied).toBeNull();
    expect(applyCoupon(100, dc({ expires_at: new Date('2027-01-01') }), now).applied).not.toBeNull();
    expect(applyCoupon(100, dc({ max_uses: 3, used_count: 3 }), now).applied).toBeNull();
    expect(applyCoupon(100, dc({ max_uses: 3, used_count: 2 }), now).applied).not.toBeNull();
    expect(applyCoupon(100, dc({ min_amount: 101 }), now).applied).toBeNull();
    expect(applyCoupon(101, dc({ min_amount: 101 }), now).applied).not.toBeNull();
  });
});

describe('addVat', () => {
  it('8% rounded, after discount', () => {
    expect(addVat(499000)).toEqual({ net_amount: 499000, vat: 39920, amount: 538920, vat_rate: 0.08 });
    expect(addVat(424150)).toMatchObject({ vat: 33932, amount: 458082 });   // 33932.0
    expect(addVat(12345)).toMatchObject({ vat: 988, amount: 13333 });       // 987.6 → 988
    expect(addVat(0)).toMatchObject({ vat: 0, amount: 0 });
  });
});

describe('codes', () => {
  it('order code = ZIZI + 6 [0-9A-Z]', () => {
    for (let i = 0; i < 500; i++) expect(genOrderCode()).toMatch(/^ZIZI[0-9A-Z]{6}$/);
    expect(new Set(Array.from({ length: 200 }, genOrderCode)).size).toBe(200);
  });
  it('password format unchanged', () => {
    for (let i = 0; i < 200; i++) expect(genPassword()).toMatch(/^Zi[A-HJ-NP-Z][a-km-z]{2}[2-9]{2}[a-km-z][2-9]{2}$/);
  });
  it('extractOrderCode: code field, then content regex', () => {
    expect(extractOrderCode({ code: 'zizi7K2M9Q' }, '')).toBe('ZIZI7K2M9Q');
    expect(extractOrderCode({ code: null }, 'MBVCB.123.zizi7k2m9q.CT tu 0123')).toBe('ZIZI7K2M9Q');
    expect(extractOrderCode({ code: 'ABC' }, 'chuyen tien ZIZIAB12 thanks')).toBe('ZIZIAB12');
    expect(extractOrderCode({}, 'thanh toan don hang')).toBe('');
    expect(extractOrderCode({}, 'ZIZI12')).toBe('');
  });
  it('course name', () => {
    expect(courseNameFromItems([{ name: 'A' }])).toBe('A');
    expect(courseNameFromItems([{ name: 'A' }, { name: 'B' }, { name: null }])).toBe('A +1 khoá khác');
    expect(courseNameFromItems([{ name: null }])).toBeNull();
  });
  it('VietQR url', () => {
    expect(vietQrUrl({ bank: 'MB', account_no: '0123', account_name: 'NGUYEN VAN A' }, 538920, 'ZIZIABC123'))
      .toBe('https://img.vietqr.io/image/MB-0123-compact2.png?amount=538920&addInfo=ZIZIABC123&accountName=NGUYEN%20VAN%20A');
    expect(vietQrUrl({ bank: 'MB', account_no: '1' }, 1, 'Z')).toContain('accountName=ZIZI%20CHINESE');
  });
});
