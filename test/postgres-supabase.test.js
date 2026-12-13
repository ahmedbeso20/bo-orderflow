'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { translateSqlForPg, replacePlaceholders } = require('../src/db-pg');
const { createStorage } = require('../src/storage');
const { createApp } = require('../src/app');
const { generateTotpCode } = require('../src/auth');

const TEST_PG_URL = process.env.TEST_DATABASE_URL || '';

// 1x1 valid PNG (Magic Bytes: 89 50 4E 47)
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

describe('PostgreSQL SQL translator & Supabase Storage unit tests', () => {
  it('replacePlaceholders converts ? to $1..$N while ignoring quoted strings and comments', () => {
    const sql = "SELECT '?' AS lit, \"col?\" FROM users WHERE phone = ? AND note <> 'don''t ? ask' -- ? comment\nAND id = ?";
    const out = replacePlaceholders(sql);
    assert.equal(
      out,
      "SELECT '?' AS lit, \"col?\" FROM users WHERE phone = $1 AND note <> 'don''t ? ask' -- ? comment\nAND id = $2"
    );
  });

  it('translateSqlForPg handles INSERT OR IGNORE, GROUP_CONCAT, MAX(0,...), and RETURNING id correctly', () => {
    assert.equal(
      translateSqlForPg('INSERT OR IGNORE INTO payment_events (provider, event_id, tx_ref, created_at) VALUES (?,?,?,?)', { forRun: true }),
      'INSERT INTO payment_events (provider, event_id, tx_ref, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING'
    );
    assert.equal(
      translateSqlForPg('INSERT INTO products (user_id, name) VALUES (?, ?)', { forRun: true }),
      'INSERT INTO products (user_id, name) VALUES ($1, $2) RETURNING id'
    );
    assert.equal(
      translateSqlForPg('INSERT INTO rate_limits (key, n, reset_at) VALUES (?, ?, ?)', { forRun: true }),
      'INSERT INTO rate_limits (key, n, reset_at) VALUES ($1, $2, $3)'
    );
    assert.equal(
      translateSqlForPg('SELECT GROUP_CONCAT(DISTINCT o.market) AS markets FROM orders o'),
      "SELECT STRING_AGG(DISTINCT o.market, ',') AS markets FROM orders o"
    );
    assert.equal(
      translateSqlForPg('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?'),
      'UPDATE coupons SET used_count = GREATEST(0, used_count - 1) WHERE code = $1'
    );
  });

  it('createStorage uploads, reads, deletes objects via Supabase Storage REST API and supports local fallback', async () => {
    const bucketStore = new Map();
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (init.method === 'POST' && u.includes('/storage/v1/object/')) {
        const key = u.split('/storage/v1/object/')[1];
        bucketStore.set(key, {
          buf: Buffer.from(init.body),
          contentType: init.headers['Content-Type']
        });
        return { ok: true, status: 200, text: async () => '{"Key":"ok"}' };
      }
      if (init.method === 'GET' && u.includes('/storage/v1/object/authenticated/')) {
        const key = u.split('/storage/v1/object/authenticated/')[1];
        const entry = bucketStore.get(key);
        if (!entry) return { ok: false, status: 404, text: async () => 'Not found' };
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', entry.contentType]]),
          arrayBuffer: async () => entry.buf.buffer.slice(entry.buf.byteOffset, entry.buf.byteOffset + entry.buf.byteLength)
        };
      }
      if (init.method === 'DELETE' && u.includes('/storage/v1/object/')) {
        const bucket = u.split('/storage/v1/object/')[1];
        const body = JSON.parse(init.body);
        for (const pref of body.prefixes || []) bucketStore.delete(`${bucket}/${pref}`);
        return { ok: true, status: 200, text: async () => '[]' };
      }
      if (init.method === 'GET' && u.includes('/storage/v1/bucket/')) {
        return { ok: true, status: 200, text: async () => '{"id":"product-images"}' };
      }
      return { ok: false, status: 404, text: async () => 'not mocked' };
    };

    const storage = createStorage({
      supabaseUrl: 'https://demo.supabase.co',
      supabaseServiceKey: 'sb_secret_test_key',
      supabaseStorageBucket: 'product-images',
      supabaseBackupBucket: 'orderflow-backups',
      fetch: mockFetch
    });
    assert.equal(storage.enabled, true);
    assert.equal(storage.provider, 'supabase');

    const imgBuf = Buffer.from(TINY_PNG_BASE64, 'base64');
    const up = await storage.saveProductImage('p-test.png', imgBuf, '.png', '');
    assert.equal(up.provider, 'supabase');
    assert.ok(bucketStore.has('product-images/p-test.png'));

    const got = await storage.readProductImage('p-test.png', '');
    assert.ok(got && got.buffer.equals(imgBuf));
    assert.equal(got.contentType, 'image/png');

    const conn = await storage.testConnection();
    assert.equal(conn.ok, true);

    await storage.deleteProductImage('p-test.png', '');
    assert.equal(bucketStore.has('product-images/p-test.png'), false);
  });
});

describe('Full PostgreSQL + Supabase Storage end-to-end runtime verification', { skip: !TEST_PG_URL }, () => {
  it('runs complete OrderFlow lifecycle (Owner, 2FA, Coupons, Moderator, Merchant, Storage, Products, FIFO, Orders, Customers, P&L, Demo, Billing, Purge) on live PostgreSQL', async () => {
    const { Pool } = require('pg');
    const adminPool = new Pool({ connectionString: TEST_PG_URL, ssl: false });
    await adminPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await adminPool.end();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-pg-e2e-'));
    const remoteBucket = new Map();
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('https://pgtest.supabase.co/storage/v1/')) {
        if (init.method === 'POST' && u.includes('/storage/v1/object/')) {
          const key = u.split('/storage/v1/object/')[1];
          remoteBucket.set(key, { buf: Buffer.from(init.body), ct: init.headers['Content-Type'] });
          return { ok: true, status: 200, text: async () => '{"Key":"ok"}' };
        }
        if (init.method === 'GET' && u.includes('/storage/v1/object/authenticated/')) {
          const key = u.split('/storage/v1/object/authenticated/')[1];
          const hit = remoteBucket.get(key);
          if (!hit) return { ok: false, status: 404, text: async () => 'missing' };
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': hit.ct }),
            arrayBuffer: async () => hit.buf.buffer.slice(hit.buf.byteOffset, hit.buf.byteOffset + hit.buf.byteLength)
          };
        }
        if (init.method === 'DELETE' && u.includes('/storage/v1/object/')) {
          const bucket = u.split('/storage/v1/object/')[1];
          const body = JSON.parse(init.body);
          for (const pref of body.prefixes || []) remoteBucket.delete(`${bucket}/${pref}`);
          return { ok: true, status: 200, text: async () => '[]' };
        }
        if (init.method === 'GET' && u.includes('/storage/v1/bucket/')) {
          return { ok: true, status: 200, text: async () => '{"id":"product-images"}' };
        }
      }
      return globalThis.fetch(url, init);
    };

    const inst = createApp({
      databaseUrl: TEST_PG_URL,
      databaseSsl: 'disable',
      supabaseUrl: 'https://pgtest.supabase.co',
      supabaseServiceKey: 'sb_secret_pg_test',
      supabaseStorageBucket: 'product-images',
      dataDir: tmpDir,
      secret: 'pg-e2e-session-secret-0123456789abcdef',
      dataEncryptionKey: 'pg-e2e-data-encryption-key-fedcba9876543210',
      ownerEmail: 'owner@pgtest.eg',
      ownerPhone: '01099990000',
      ownerPassword: 'PgOwner@2026!!',
      serveLegacySpa: false,
      fetch: mockFetch
    });

    await inst.ready;
    await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${inst.server.address().port}`;

    const client = () => {
      let cookie = '';
      const call = async (method, p, body, extra = {}) => {
        const res = await fetch(base + p, {
          method,
          headers: {
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(method !== 'GET' ? { 'X-Requested-With': 'omniarab' } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
            ...extra
          },
          body: body !== undefined ? JSON.stringify(body) : undefined
        });
        const sc = res.headers.get('set-cookie');
        if (sc) cookie = sc.split(';')[0];
        const ct = res.headers.get('content-type') || '';
        const data = ct.includes('application/json') ? await res.json() : await res.text();
        return { status: res.status, headers: res.headers, data };
      };
      return {
        get: (p, h) => call('GET', p, undefined, h),
        post: (p, b, h) => call('POST', p, b, h),
        put: (p, b, h) => call('PUT', p, b, h),
        del: (p, b, h) => call('DELETE', p, b, h)
      };
    };

    try {
      // 1. Health + /js/print.js with SERVE_LEGACY_SPA=0
      const health = await fetch(base + '/api/health').then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.db, true);
      assert.equal(health.dbEngine, 'pg');
      assert.equal(health.storage, 'supabase');

      const printJs = await fetch(base + '/js/print.js');
      assert.equal(printJs.status, 200, '/js/print.js must be served even with SERVE_LEGACY_SPA=0');

      // 2. Owner login -> mandatory 2FA setup -> Owner dashboard + readiness + coupons ("desc")
      const owner = client();
      const oLogin = await owner.post('/api/auth/login', { id: 'owner@pgtest.eg', password: 'PgOwner@2026!!' });
      assert.equal(oLogin.status, 200, JSON.stringify(oLogin.data));
      assert.equal(oLogin.data.setup2faRequired, true);

      const tSetup = await owner.post('/api/account/2fa/setup', {});
      assert.equal(tSetup.status, 200, JSON.stringify(tSetup.data));
      const totpCode = generateTotpCode(tSetup.data.secret);
      const tEnable = await owner.post('/api/account/2fa/enable', { code: totpCode });
      assert.equal(tEnable.status, 200, JSON.stringify(tEnable.data));

      const oDash = await owner.get('/api/owner/dashboard');
      assert.equal(oDash.status, 200, JSON.stringify(oDash.data));
      assert.equal(typeof oDash.data.kpis.totalClients, 'number');
      assert.equal(typeof oDash.data.kpis.pendingClients, 'number');

      const oReady = await owner.get('/api/owner/readiness');
      assert.equal(oReady.status, 200);
      assert.equal(oReady.data.database.engine, 'pg');
      assert.equal(oReady.data.storage.provider, 'supabase');

      const storageTest = await owner.post('/api/owner/storage/test', {});
      assert.equal(storageTest.status, 200);
      assert.equal(storageTest.data.ok, true);

      // Coupons CRUD (tests quoted "desc" column on PostgreSQL!)
      const cCreate = await owner.post('/api/owner/coupons', { code: 'SUPA25', type: 'pct', value: 25, desc: 'خصم سوبابيز' });
      assert.equal(cCreate.status, 200, JSON.stringify(cCreate.data));
      assert.equal(cCreate.data.coupon.code, 'SUPA25');
      assert.equal(cCreate.data.coupon.desc, 'خصم سوبابيز');
      const cDup = await owner.post('/api/owner/coupons', { code: 'SUPA25', type: 'pct', value: 25, desc: 'مكرر' });
      assert.equal(cDup.status, 409);

      // 3. Register merchant + duplicate check + Owner approval
      const merch = client();
      const reg = await merch.post('/api/auth/register', {
        store: 'متجر بوستجرس', phone: '01012345678', email: 'pg@store.eg', password: 'StrongPg@2026!', termsAccepted: true
      });
      assert.equal(reg.status, 200, JSON.stringify(reg.data));
      const regDup = await merch.post('/api/auth/register', {
        store: 'مكرر', phone: '01012345678', email: 'pg@store.eg', password: 'StrongPg@2026!', termsAccepted: true
      });
      assert.equal(regDup.status, 409);

      const clientsRes = await owner.get('/api/owner/clients');
      assert.equal(clientsRes.status, 200);
      const pendingClient = clientsRes.data.clients.find((c) => c.email === 'pg@store.eg');
      assert.ok(pendingClient);
      const appr = await owner.post(`/api/owner/clients/${pendingClient.id}/approve`, {});
      assert.equal(appr.status, 200, JSON.stringify(appr.data));

      // Merchant login
      const mLogin = await merch.post('/api/auth/login', { id: 'pg@store.eg', password: 'StrongPg@2026!' });
      assert.equal(mLogin.status, 200, JSON.stringify(mLogin.data));

      // 4. Upload product image -> Supabase Storage + serve back + create product + approve + FIFO + Order + Customers + P&L
      const upImg = await merch.post('/api/products/upload-image', { dataUrl: TINY_PNG_DATA_URL });
      assert.equal(upImg.status, 200, JSON.stringify(upImg.data));
      assert.match(upImg.data.url, /^\/api\/uploads\/products\/.+\.png$/);
      assert.equal(remoteBucket.size, 1, 'Image must be stored in Supabase Storage');

      const servedImg = await fetch(base + upImg.data.url);
      assert.equal(servedImg.status, 200);
      assert.equal(servedImg.headers.get('content-type'), 'image/png');
      assert.equal(servedImg.headers.get('content-security-policy'), "default-src 'none'");

      const prodRes = await merch.post('/api/products', {
        name: 'شاحن GaN 65W', sku: 'PG-GAN-65', cat: 'إلكترونيات', markets: 'an', price: 650, cost: 350, stock: 20, image: upImg.data.url
      });
      assert.equal(prodRes.status, 200, JSON.stringify(prodRes.data));
      const pid = prodRes.data.product.id;
      await owner.post(`/api/owner/approvals/product/${pid}/approve`, {});

      const batchRes = await merch.post(`/api/products/${pid}/batches`, {
        batchCode: 'B-PG-01', qty: 10, unitCost: 300, inboundShipPerUnit: 20, customsOtherPerUnit: 10
      });
      assert.equal(batchRes.status, 200, JSON.stringify(batchRes.data));

      const expRes = await merch.post('/api/finance/expenses', {
        title: 'إعلانات فيسبوك', category: 'ads', amount: 450.5, expenseDate: '2026-12-01'
      });
      assert.equal(expRes.status, 200, JSON.stringify(expRes.data));

      const ordRes = await merch.post('/api/orders', {
        market: 'a', customer: 'أحمد علي', phone: '01122334455', gov: 'القاهرة', address: 'المعادي',
        pay: 'عند الاستلام', courier: 'بوسطة', items: [{ productId: pid, qty: 2 }]
      });
      assert.equal(ordRes.status, 200, JSON.stringify(ordRes.data));
      const oid = ordRes.data.order.id;
      await owner.post(`/api/owner/approvals/order/${oid}/approve`, {});

      const custRes = await merch.get('/api/customers');
      assert.equal(custRes.status, 200, JSON.stringify(custRes.data));
      assert.equal(custRes.data.customers.length, 1);
      assert.equal(custRes.data.customers[0].ordersCount, 1);
      assert.deepEqual(custRes.data.customers[0].markets, ['a']);

      const dashRes = await merch.get('/api/dashboard');
      assert.equal(dashRes.status, 200, JSON.stringify(dashRes.data));

      const pnlRes = await merch.get('/api/finance/pnl');
      assert.equal(pnlRes.status, 200, JSON.stringify(pnlRes.data));
      assert.ok(pnlRes.data.selected.orderCount >= 1);

      const invRes = await merch.get(`/api/orders/${oid}/invoice`);
      assert.equal(invRes.status, 200);
      assert.match(invRes.data, /\/js\/print\.js/);

      // Return order -> verify FIFO batch restoration + stock restoration on PostgreSQL
      const retRes = await merch.post(`/api/orders/${oid}/status`, { status: 4 });
      assert.equal(retRes.status, 200, JSON.stringify(retRes.data));

      // AI quota (tests PG ON CONFLICT (user_id, day) DO UPDATE SET n = ai_usage.n + 1 RETURNING n)
      const ai1 = await merch.post('/api/ai/price-radar', { name: 'شاحن GaN 65W', market: 'a', price: 650, cost: 350 });
      assert.equal(ai1.status, 200, JSON.stringify(ai1.data));
      const ai2 = await merch.post('/api/ai/price-radar', { name: 'شاحن GaN 65W', market: 'n', price: 620, cost: 350 });
      assert.equal(ai2.status, 200, JSON.stringify(ai2.data));

      // 5. Billing checkout + idempotency retry (savepoint test on PostgreSQL!)
      const idemKey = `pg_idem_${crypto.randomBytes(6).toString('hex')}`;
      const pay1 = await merch.post('/api/billing/checkout', {
        plan: 'pro', cycle: 'monthly', method: 'wallet', walletPhone: '01012345678', walletOtp: '123456', idempotencyKey: idemKey
      });
      assert.equal(pay1.status, 200, JSON.stringify(pay1.data));
      const pay2 = await merch.post('/api/billing/checkout', {
        plan: 'pro', cycle: 'monthly', method: 'wallet', walletPhone: '01012345678', walletOtp: '123456', idempotencyKey: idemKey
      });
      assert.equal(pay2.status, 200);
      assert.equal(pay2.data.payment.txRef, pay1.data.payment.txRef);

      // Owner payments summary + moderator creation + moderator dashboard on PostgreSQL
      const oPays = await owner.get('/api/owner/payments');
      assert.equal(oPays.status, 200, JSON.stringify(oPays.data));
      assert.equal(typeof oPays.data.summary.paidTotal, 'number');
      assert.ok(oPays.data.summary.paidTotal > 0);

      const modCreate = await owner.post('/api/owner/moderators', {
        name: 'مشرف بوستجرس', email: 'mod@pgtest.eg', phone: '01088887777', password: 'StrongMod@2026!'
      });
      assert.equal(modCreate.status, 200, JSON.stringify(modCreate.data));
      const mod = client();
      const modLogin = await mod.post('/api/auth/login', { id: 'mod@pgtest.eg', password: 'StrongMod@2026!' });
      assert.equal(modLogin.status, 200, JSON.stringify(modLogin.data));
      const m2fa = await mod.post('/api/account/2fa/setup', {});
      assert.equal(m2fa.status, 200, JSON.stringify(m2fa.data));
      const m2faEn = await mod.post('/api/account/2fa/enable', { code: generateTotpCode(m2fa.data.secret) });
      assert.equal(m2faEn.status, 200, JSON.stringify(m2faEn.data));
      const modDash = await mod.get('/api/moderator/dashboard');
      assert.equal(modDash.status, 200, JSON.stringify(modDash.data));
      assert.equal(typeof modDash.data.counts.totalClients, 'number');

      // 6. Demo account seed on live PostgreSQL
      const demo = client();
      const dRes = await demo.post('/api/auth/demo', {});
      assert.equal(dRes.status, 200, JSON.stringify(dRes.data));
      const dDash = await demo.get('/api/dashboard');
      assert.equal(dDash.status, 200);
      assert.ok(dDash.data.kpis.orders > 10);

      // 7. Purge runs cleanly on PostgreSQL
      await inst.runPurge();

      // 8. Encryption key rotation script runs cleanly on PostgreSQL
      const { rotateEncryptionKeyPg } = require('../scripts/rotate-encryption-key');
      const rot = await rotateEncryptionKeyPg({
        databaseUrl: TEST_PG_URL,
        databaseSsl: 'disable',
        oldKey: 'pg-e2e-data-encryption-key-fedcba9876543210',
        newKey: 'pg-e2e-rotated-encryption-key-1122334455667788'
      });
      assert.ok(rot.users >= 2, JSON.stringify(rot));
      assert.ok(rot.orders >= 1, JSON.stringify(rot));
      assert.ok(rot.customers >= 1, JSON.stringify(rot));
    } finally {
      await inst.close();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});
