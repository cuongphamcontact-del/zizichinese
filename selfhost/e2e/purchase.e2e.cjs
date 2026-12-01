const { chromium, devices } = require('playwright');
const fs = require('fs');
const BASE = 'http://127.0.0.1:6100', MAILS = process.argv[2], KEY = 'test-sepay-key';
const email = `e2e-${Date.now()}@example.com`;
const step = (m) => console.log('✔', m);
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices['iPhone 13'] });
  const p = await ctx.newPage();
  const sbReq = []; const errs = [];
  p.on('request', r => { if (r.url().includes('supabase.co')) sbReq.push(r.url()); });
  p.on('pageerror', e => errs.push(e.message));
  await p.goto(BASE + '/', { waitUntil: 'networkidle' });
  await p.evaluate(() => openProduct('hsk1')); await p.waitForTimeout(500);
  step('Mở trang khoá HSK1');
  await p.evaluate(() => buyNow()); await p.waitForTimeout(500);
  await p.fill('#co_name', 'Học Viên E2E'); await p.fill('#co_email', email); await p.fill('#co_phone', '0912345678');
  await p.click('#createOrderBtn');
  await p.waitForFunction(() => /^ZIZI[A-Z0-9]{6}$/.test(document.getElementById('payCode')?.textContent || ''), null, { timeout: 15000 });
  const code = await p.textContent('#payCode'); const amountTxt = await p.textContent('#payAmount');
  const qr = await p.getAttribute('#qrImg', 'src');
  step(`Tạo đơn thật: ${code}, số tiền ${amountTxt}, QR ${qr.slice(0, 60)}…`);
  const amount = Number(amountTxt.replace(/\D/g, ''));
  await p.screenshot({ path: 'e2e-1-qr.png' });
  // Giả lập SePay báo tiền về
  const r = await fetch(BASE + '/api/webhooks/sepay', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Apikey ' + KEY },
    body: JSON.stringify({ id: Date.now(), gateway: 'MBBank', transactionDate: '2026-12-01 10:00:00', accountNumber: '0123456789', code: null,
      content: `${code} chuyen tien`, transferType: 'in', transferAmount: amount, accumulated: 0, subAccount: null, referenceCode: 'FT' + Date.now(), description: '' }) });
  step('Webhook SePay → ' + r.status + ' ' + (await r.text()));
  await p.waitForSelector('#successBox', { state: 'visible', timeout: 20000 });
  step('Trang tự chuyển sang "thanh toán thành công"');
  await p.screenshot({ path: 'e2e-2-success.png' });
  // Email cấp tài khoản
  const mail = fs.readFileSync(MAILS, 'utf8').trim().split('\n').map(JSON.parse).filter(m => m.to === email).pop();
  const pass = (mail.html.match(/Mật khẩu<\/td><td[^>]*><b>([^<]+)<\/b>/) || [])[1];
  step(`Email "${mail.subject}" → mật khẩu ${pass ? 'có' : 'KHÔNG có'}`);
  // Đăng nhập bằng mật khẩu trong email (trình duyệt mới, như học viên mở email)
  const ctx2 = await b.newContext({ ...devices['iPhone 13'] }); const p2 = await ctx2.newPage();
  await p2.goto(BASE + '/', { waitUntil: 'networkidle' });
  await p2.evaluate(() => openAuth('login')); await p2.waitForTimeout(300);
  await p2.fill('#au_email', email); await p2.fill('#authPass', pass); await p2.click('#authSubmit');
  await p2.waitForTimeout(2500);
  const owned = await p2.evaluate(() => localStorage.getItem('zizi_owned'));
  const bodyTxt = await p2.evaluate(() => document.body.innerText);
  step('Đăng nhập xong. Trang Khóa học của tôi có HSK1: ' + /Khóa học của tôi[\s\S]*HSK ?1/.test(bodyTxt));
  await p2.screenshot({ path: 'e2e-3-loggedin.png' });
  console.log('Yêu cầu tới supabase.co:', sbReq.length, '| Lỗi JS:', errs.slice(0, 5));
  await b.close();
})().catch(e => { console.error('✘', e.message); process.exit(1); });
