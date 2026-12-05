'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createApp } = require('../src/app');
const { generateTotpCode, hashPassword, verifyPassword, needsPasswordRehash } = require('../src/auth');
const { callRaw, safeTrackingUrl } = require('../src/connectors');

const VALID_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function startApp(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-sec-v2-'));
  const inst = createApp({
    dbFile: ':memory:',
    dataDir: tmpDir,
    backupDir: path.join(tmpDir, 'backups'),
    uploadsDir: path.join(tmpDir, 'uploads', 'products'),
    secret: 'sec-v2-session-secret-must-be-at-least-32-chars!!',
    dataEncryptionKey: 'sec-v2-data-enc-key-must-be-at-least-32-chars!!',
    ownerEmail: 'owner@secv2.eg',
    ownerPhone: '01099990020',
    ownerPassword: 'OwnerSecV2@2026!',
    courierWebhookSecret: 'global-courier-secret-32chars-minimum!',
    courierWebhookSecrets: {
      bosta: 'bosta-dedicated-hmac-secret-32chars!!',
      mylerz: 'mylerz-dedicated-hmac-secret-32chars!'
    },
    ...overrides
  });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const { port } = inst.server.address();
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, p, body, headers = {}) => {
    const isRaw = typeof body === 'string';
    const res = await fetch(base + p, {
      method,
      redirect: 'manual',
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'X-Requested-With': 'omniarab' } : {}),
        ...headers
      },
      body: body !== undefined ? (isRaw ? body : JSON.stringify(body)) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, headers: res.headers, text, json };
  };
  const q = (sql) => inst.db.prepare(sql);
  const cleanup = async () => {
    await inst.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  };
  return { ...inst, q, base, req, tmpDir, cleanup };
}

async function loginOwner(app) {
  const r = await app.req('POST', '/api/auth/login', { id: 'owner@secv2.eg', password: 'OwnerSecV2@2026!' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  let cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  if (r.json.setup2faRequired) {
    const setup = await app.req('POST', '/api/account/2fa/setup', {}, { Cookie: cookie });
    const en = await app.req('POST', '/api/account/2fa/enable', { code: generateTotpCode(setup.json.secret) }, { Cookie: cookie });
    cookie = (en.headers.get('set-cookie') || '').split(';')[0] || cookie;
  }
  return cookie;
}

async function createMerchant(app, ownerCookie, { phone, email, store = 'متجر أمان' }) {
  const reg = await app.req('POST', '/api/auth/register', {
    store,
    phone,
    email,
    password: 'MerchantSec@2026!',
    termsAccepted: true
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const id = reg.json.account.id;
  await app.req('POST', `/api/owner/clients/${id}/approve`, {}, { Cookie: ownerCookie });
  const login = await app.req('POST', '/api/auth/login', { id: email, password: 'MerchantSec@2026!' });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  return { id, cookie, me: login.json.me };
}

describe('حزمة تقوية الأمان v2 (Security Hardening v2)', () => {
  it('1. تفرض ترويسات HSTS preload و X-Frame-Options DENY و CSP الصارم عند enforcedProd حتى لو NODE_ENV=development', async () => {
    const app = await startApp({
      nodeEnv: 'development',
      production: false,
      appUrl: 'https://app.orderflow.eg'
    });
    try {
      const res = await app.req('GET', '/api/health');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000; includeSubDomains; preload/);
      const csp = res.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("frame-ancestors 'none'"));
      assert.ok(csp.includes('upgrade-insecure-requests'));
    } finally {
      await app.cleanup();
    }
  });

  it('2. تدعم الترقية الشفافة لكلمات المرور من scrypt s1 إلى s2 (N=32768) وتلزم 12 حرفًا للمشرفين', async () => {
    const h2 = await hashPassword('StrongV2@2026!');
    assert.ok(h2.startsWith('s2$'));
    assert.equal(await verifyPassword('StrongV2@2026!', h2), true);
    assert.equal(needsPasswordRehash(h2), false);

    // إنشاء هاش s1 قديم والتحقق من ترقيته تلقائيًا عند تسجيل الدخول
    const salt = crypto.randomBytes(16);
    const s1Key = crypto.scryptSync('LegacyPass@2026!', salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const legacyHash = `s1$${salt.toString('base64')}$${s1Key.toString('base64')}`;
    assert.equal(needsPasswordRehash(legacyHash), true);
    assert.equal(await verifyPassword('LegacyPass@2026!', legacyHash), true);

    const app = await startApp();
    try {
      const ownerCookie = await loginOwner(app);
      const m = await createMerchant(app, ownerCookie, { phone: '01044440001', email: 's1@secv2.eg' });
      app.q('UPDATE users SET pass_hash = ? WHERE id = ?').run(legacyHash, m.id);

      const login = await app.req('POST', '/api/auth/login', { id: 's1@secv2.eg', password: 'LegacyPass@2026!' });
      assert.equal(login.status, 200);
      const afterHash = app.q('SELECT pass_hash FROM users WHERE id = ?').get(m.id).pass_hash;
      assert.ok(afterHash.startsWith('s2$'), 'يجب ترقية الهاش القديم s1 إلى s2 تلقائيًا بعد الدخول');

      // رفض كلمة مرور مشرف أقل من 12 حرفًا
      const shortMod = await app.req('POST', '/api/owner/moderators', {
        fullName: 'مشرف قصير',
        email: 'shortmod@secv2.eg',
        phone: '01044440009',
        password: 'Short@123'
      }, { Cookie: ownerCookie });
      assert.equal(shortMod.status, 400);
      assert.match(shortMod.json.error, /12/);
    } finally {
      await app.cleanup();
    }
  });

  it('3. تشدّد Webhook شركات الشحن: ترفض المفتاح النصي x-webhook-secret وتفرض HMAC مخصّص لكل شركة + منع Replay + مطابقة الشركة', async () => {
    const app = await startApp();
    try {
      const ownerCookie = await loginOwner(app);
      const m = await createMerchant(app, ownerCookie, { phone: '01044440002', email: 'wh@secv2.eg' });
      const prod = await app.req('POST', '/api/products', {
        name: 'سماعة اختبار', sku: 'WH-SKU-1', price: 400, cost: 200, stock: 10, markets: 'a'
      }, { Cookie: m.cookie });
      const ord = await app.req('POST', '/api/orders', {
        customer: 'أحمد حسن', phone: '01012345678', gov: 'القاهرة', market: 'a',
        pay: 'عند الاستلام', courier: 'بوسطة', items: [{ productId: prod.json.product.id, qty: 1 }]
      }, { Cookie: m.cookie });
      const orderId = ord.json.order.id;
      app.q("UPDATE orders SET awb_number = 'BST-778899', status = 1 WHERE id = ?").run(orderId);

      const payload = JSON.stringify({ eventId: 'evt-bosta-001', trackingNumber: 'BST-778899', status: 'Delivered' });

      // 1) رفض تمرير المفتاح النصي المباشر بدون HMAC
      const plainSecretRes = await app.req('POST', '/api/webhooks/couriers/bosta', payload, {
        'x-webhook-secret': 'bosta-dedicated-hmac-secret-32chars!!'
      });
      assert.equal(plainSecretRes.status, 401);

      // 2) رفض استخدام مفتاح شركة أخرى (Mylerz) على مسار Bosta
      const wrongCourierSig = crypto.createHmac('sha256', 'mylerz-dedicated-hmac-secret-32chars!').update(payload).digest('hex');
      const wrongKeyRes = await app.req('POST', '/api/webhooks/couriers/bosta', payload, {
        'x-courier-signature': `sha256=${wrongCourierSig}`
      });
      assert.equal(wrongKeyRes.status, 401);

      // 3) رفض محاولة تحديث طلب بوسطة عبر مسار Mylerz حتى بتوقيع Mylerz الصحيح
      const crossCourierRes = await app.req('POST', '/api/webhooks/couriers/mylerz', payload, {
        'x-courier-signature': `sha256=${wrongCourierSig}`
      });
      assert.equal(crossCourierRes.status, 200);
      assert.equal(crossCourierRes.json.matched, false);

      // 4) رفض طابع زمني قديم (أقدم من 5 دقائق)
      const validBostaSig = crypto.createHmac('sha256', 'bosta-dedicated-hmac-secret-32chars!!').update(payload).digest('hex');
      const staleRes = await app.req('POST', '/api/webhooks/couriers/bosta', payload, {
        'x-courier-signature': `sha256=${validBostaSig}`,
        'x-webhook-timestamp': String(Math.floor((Date.now() - 10 * 60_000) / 1000))
      });
      assert.equal(staleRes.status, 401);
      assert.equal(staleRes.json.code, 'STALE_WEBHOOK');

      // 5) قبول الطلب الصالح بتوقيع Bosta الصحيح وطابع وقت حديث
      const okRes = await app.req('POST', '/api/webhooks/couriers/bosta', payload, {
        'x-courier-signature': `sha256=${validBostaSig}`,
        'x-webhook-timestamp': String(Math.floor(Date.now() / 1000))
      });
      assert.equal(okRes.status, 200, JSON.stringify(okRes.json));
      assert.equal(okRes.json.matched, true);
      assert.equal(okRes.json.duplicate, false);
      assert.equal(okRes.json.status, 2);

      // 6) منع إعادة التشغيل (Replay) لنفس الحدث
      const replayRes = await app.req('POST', '/api/webhooks/couriers/bosta', payload, {
        'x-courier-signature': `sha256=${validBostaSig}`,
        'x-webhook-timestamp': String(Math.floor(Date.now() / 1000))
      });
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.json.duplicate, true);
    } finally {
      await app.cleanup();
    }
  });

  it('4. تصلح وتؤمّن مسار Amazon OAuth (parseCookies + HKDF state + ربط الجلسة ومنع تبديل الحساب)', async () => {
    const app = await startApp({
      amazonAppId: 'amzn1.sp.solution.test',
      amazonClientId: 'amzn1.app.client.test',
      amazonClientSecret: 'amzn1.app.secret.test',
      fetch: async (url) => {
        if (String(url).includes('api.amazon.com/auth/o2/token')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ refresh_token: 'Atzr|oauth-refresh-token-123' })
          };
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }
    });
    try {
      const ownerCookie = await loginOwner(app);
      const m1 = await createMerchant(app, ownerCookie, { phone: '01044440003', email: 'amz1@secv2.eg' });
      const m2 = await createMerchant(app, ownerCookie, { phone: '01044440004', email: 'amz2@secv2.eg' });

      const startRes = await app.req('GET', '/api/integrations/amazon/oauth/start', undefined, { Cookie: m1.cookie });
      assert.equal(startRes.status, 200, JSON.stringify(startRes.json));
      const stateCookie = (startRes.headers.get('set-cookie') || '').split(';')[0];
      assert.ok(stateCookie.startsWith('of_amz_state='));
      const nonce = new URL(startRes.json.authUrl).searchParams.get('state');
      assert.ok(nonce);

      // محاولة إتمام Callback أثناء تسجيل دخول مستخدم مختلف -> 403
      const hijackRes = await app.req(
        'GET',
        `/api/integrations/amazon/oauth/callback?spapi_oauth_code=CODE1&state=${encodeURIComponent(nonce)}&selling_partner_id=A2TEST1`,
        undefined,
        { Cookie: `${m2.cookie}; ${stateCookie}` }
      );
      assert.equal(hijackRes.status, 403);

      // إتمام Callback لنفس المستخدم -> 302 ناجح وحفظ الاتصال مشفرًا
      const okCb = await app.req(
        'GET',
        `/api/integrations/amazon/oauth/callback?spapi_oauth_code=CODE1&state=${encodeURIComponent(nonce)}&selling_partner_id=A2TEST1`,
        undefined,
        { Cookie: `${m1.cookie}; ${stateCookie}` }
      );
      assert.equal(okCb.status, 302);
      assert.match(okCb.headers.get('location') || '', /amazon=connected/);
      const conn = app.q("SELECT * FROM marketplace_connections WHERE user_id = ? AND platform = 'a'").get(m1.id);
      assert.ok(conn && conn.creds_enc.startsWith('enc:v1:'));
    } finally {
      await app.cleanup();
    }
  });

  it('5. تعزل معالجة طابور المزامنة (sync_outbox) لكل تاجر وتمنع معالجة وظائف تاجر آخر', async () => {
    const app = await startApp();
    try {
      const ownerCookie = await loginOwner(app);
      const m1 = await createMerchant(app, ownerCookie, { phone: '01044440005', email: 'ob1@secv2.eg' });
      const m2 = await createMerchant(app, ownerCookie, { phone: '01044440006', email: 'ob2@secv2.eg' });
      const now = new Date(Date.now() - 5000).toISOString();

      app.q(`INSERT INTO sync_outbox (user_id, platform, sku, qty, status, attempts, next_retry_at, last_error, created_at, updated_at)
             VALUES (?, 'a', 'OTHER-SKU', 5, 'pending', 0, ?, '', ?, ?)`).run(m2.id, now, now, now);

      // m1 يشغّل outbox/process -> لا يرى ولا يعالج وظيفة m2
      const r1 = await app.req('POST', '/api/integrations/outbox/process', {}, { Cookie: m1.cookie });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.processed, 0);

      const m2Job = app.q('SELECT status FROM sync_outbox WHERE user_id = ?').get(m2.id);
      assert.equal(m2Job.status, 'pending', 'وظيفة التاجر الآخر يجب ألا تتأثر');
    } finally {
      await app.cleanup();
    }
  });

  it('6. تغلق تجاوز حصة الصور في استيراد CSV وتمنع Gzip Bomb وتنظّف روابط التتبع الخطرة', async () => {
    const app = await startApp();
    try {
      const ownerCookie = await loginOwner(app);
      const m = await createMerchant(app, ownerCookie, { phone: '01044440007', email: 'csv@secv2.eg' });

      // استيراد CSV يحتوي صورة Base64 يجب أن يسجّل في user_uploads
      const csvRes = await app.req('POST', '/api/products/import', {
        rows: [{ name: 'منتج بصورة', sku: 'CSV-IMG-1', price: 150, stock: 5, markets: 'a', image: VALID_PNG_DATA_URL }]
      }, { Cookie: m.cookie });
      assert.equal(csvRes.status, 200);
      assert.equal(csvRes.json.imported, 1);
      const uploadedCount = app.q('SELECT COUNT(*) n FROM user_uploads WHERE user_id = ?').get(m.id).n;
      assert.equal(uploadedCount, 1, 'صور CSV يجب أن تُحسب ضمن user_uploads');

      // حجب روابط التتبع الخطرة
      assert.equal(safeTrackingUrl('javascript:alert(1)'), '');
      assert.equal(safeTrackingUrl('http://insecure.example/track'), '');
      assert.equal(safeTrackingUrl('https://127.0.0.1/internal'), '');
      assert.equal(safeTrackingUrl('https://www.aramex.com/track/123'), 'https://www.aramex.com/track/123');

      // منع Gzip Bomb في callRaw
      const bigZeros = Buffer.alloc(2 * 1024 * 1024, 0x41);
      const gz = zlib.gzipSync(bigZeros);
      await assert.rejects(
        () => callRaw(async () => ({ ok: true, status: 200, arrayBuffer: async () => gz, headers: {} }), 'https://example.com/report.gz', {
          compressionAlgorithm: 'GZIP',
          maxOutputLength: 64 * 1024
        }),
        /Gzip Bomb|الحد الآمن/
      );
    } finally {
      await app.cleanup();
    }
  });

  it('7. تحجب اسم المشتري عن Gemini في /api/ai/order-message وتستبدله محليًا وتسجّل الوصول في pii_access_log (بما يشمل /api/returns)', async () => {
    let seenPrompt = '';
    const app = await startApp({
      geminiKey: 'test-gemini-key',
      fetch: async (_url, init) => {
        seenPrompt = String(init.body || '');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: 'أهلًا يا {{CUSTOMER_NAME}}، طلبك في الطريق!' }] } }]
          })
        };
      }
    });
    try {
      const ownerCookie = await loginOwner(app);
      const m = await createMerchant(app, ownerCookie, { phone: '01044440008', email: 'pii@secv2.eg' });
      const prod = await app.req('POST', '/api/products', {
        name: 'شاحن سريع', sku: 'PII-SKU-1', price: 250, cost: 100, stock: 5, markets: 'a'
      }, { Cookie: m.cookie });
      const ord = await app.req('POST', '/api/orders', {
        customer: 'سارة عبدالرحمن السري', phone: '01098765432', gov: 'الإسكندرية', address: '15 شارع سري جدًا',
        market: 'a', pay: 'عند الاستلام', courier: 'بوسطة', items: [{ productId: prod.json.product.id, qty: 1 }]
      }, { Cookie: m.cookie });
      const orderId = ord.json.order.id;

      const aiMsg = await app.req('POST', '/api/ai/order-message', { orderId }, { Cookie: m.cookie });
      assert.equal(aiMsg.status, 200);
      assert.equal(aiMsg.json.source, 'gemini');
      assert.ok(aiMsg.json.text.includes('سارة عبدالرحمن السري'), 'يجب استبدال اسم المشتري محليًا قبل الإرجاع للتاجر');
      assert.equal(seenPrompt.includes('سارة عبدالرحمن السري'), false, 'ممنوع إرسال اسم المشتري إلى Gemini');
      assert.equal(seenPrompt.includes('01098765432'), false, 'ممنوع إرسال هاتف المشتري إلى Gemini');
      assert.equal(seenPrompt.includes('15 شارع سري جدًا'), false, 'ممنوع إرسال عنوان المشتري إلى Gemini');

      // تحويل الطلب إلى مرتجع والتحقق من تسجيل pii_access_log في /api/returns
      app.q('UPDATE orders SET status = 3 WHERE id = ?').run(orderId);
      const retRes = await app.req('GET', '/api/returns', undefined, { Cookie: m.cookie });
      assert.equal(retRes.status, 200);

      const piiLogs = app.q('SELECT action FROM pii_access_log WHERE owner_user_id = ?').all(m.id).map((x) => x.action);
      assert.ok(piiLogs.includes('ai_order_message'));
      assert.ok(piiLogs.includes('returns_list'));
    } finally {
      await app.cleanup();
    }
  });

  it('8. تمنع استغلال سباق الكوبونات (TOCTOU) عند طلبات الدفع المتزامنة لـ max_uses = 1', async () => {
    let chargeCount = 0;
    const app = await startApp({
      paymentProvider: 'hosted',
      paymentApiUrl: 'https://gateway.example.com/charges',
      paymentApiKey: 'test-gw-key',
      paymentWebhookSecret: 'test-wh-secret',
      fetch: async () => {
        chargeCount++;
        await new Promise((r) => setTimeout(r, 40));
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `gw-${chargeCount}`, checkout_url: `https://gateway.example.com/pay/${chargeCount}` })
        };
      }
    });
    try {
      const ownerCookie = await loginOwner(app);
      const m1 = await createMerchant(app, ownerCookie, { phone: '01044440010', email: 'cpn1@secv2.eg' });
      const m2 = await createMerchant(app, ownerCookie, { phone: '01044440011', email: 'cpn2@secv2.eg' });

      const cRes = await app.req('POST', '/api/owner/coupons', {
        code: 'ONCEONLY', type: 'pct', value: 20, maxUses: 1
      }, { Cookie: ownerCookie });
      assert.equal(cRes.status, 200);

      const [r1, r2] = await Promise.all([
        app.req('POST', '/api/billing/checkout', { plan: 'pro', cycle: 'monthly', method: 'card', coupon: 'ONCEONLY' }, { Cookie: m1.cookie }),
        app.req('POST', '/api/billing/checkout', { plan: 'pro', cycle: 'monthly', method: 'card', coupon: 'ONCEONLY' }, { Cookie: m2.cookie })
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, [200, 409], `يجب أن ينجح طلب واحد فقط ويُرفض الآخر بـ 409: ${JSON.stringify([r1.json, r2.json])}`);
      const usedCount = app.q("SELECT used_count FROM coupons WHERE code = 'ONCEONLY'").get().used_count;
      assert.equal(usedCount, 1);
    } finally {
      await app.cleanup();
    }
  });
});
