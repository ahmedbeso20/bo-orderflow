'use strict';
// طبقة الدفع الموحّدة: تحمّل مزوّد الدفع المضبوط وتدير دورة حياة العملية بأمان.
//   pending → paid | failed | cancelled | review
// تفعيل الباقة يحدث في مكان واحد فقط (settle) وبشروط: عملية معلّقة + مبلغ مطابق + حدث غير مكرّر.
const crypto = require('node:crypto');
const { HttpError, bad } = require('../util');
const { GATEWAY_METHODS } = require('../domain');

const DAY_MS = 86400_000;
const SAFE_NAME = /^[a-z0-9_-]+$/;
const PENDING_TTL_MS = 24 * 3600_000;

const MAX_REDIRECT_CACHE = 2000;

function loadProvider(cfg) {
  const name = cfg.payments.provider;
  if (!name) return null;
  if (!SAFE_NAME.test(name) || name.startsWith('_')) { console.error(`[payments] اسم المزوّد غير صالح: ${name}`); return null; }
  let factory;
  try { factory = require(`./providers/${name}`); }
  catch (e) { console.error(`[payments] تعذّر تحميل المزوّد "${name}": ${e.message}`); return null; }
  const p = factory(cfg);
  if ((p.mode === 'sandbox' || p.mode === 'test') && cfg.enforcedProd && !cfg.payments.allowSandboxInProduction) {
    console.error('[payments] البيئة التجريبية/الاختبارية معطّلة في الإنتاج. اضبط PAYMENT_PROVIDER على بوابة حقيقية بوضع live.');
    return null;
  }
  p.id = name;
  return p;
}

function createPayments(app) {
  const { cfg, q, tx } = app;
  const provider = loadProvider(cfg);
  const pendingRedirectUrls = new Map();

  const cacheRedirectUrl = (txRef, url) => {
    if (!txRef || !url) return;
    if (pendingRedirectUrls.has(txRef)) pendingRedirectUrls.delete(txRef);
    pendingRedirectUrls.set(txRef, url);
    if (pendingRedirectUrls.size > MAX_REDIRECT_CACHE) {
      const oldestKey = pendingRedirectUrls.keys().next().value;
      if (oldestKey !== undefined) pendingRedirectUrls.delete(oldestKey);
    }
  };

  const methods = () => (provider ? provider.methods.filter((m) => GATEWAY_METHODS[m]).map((m) => GATEWAY_METHODS[m]) : []);

  /** ما يحتاجه المتصفح لعرض حالة الدفع الخارجي والمحفظة (لا أسرار هنا) */
  const publicConfig = () => ({
    enabled: Boolean(provider),
    provider: provider ? provider.id : null,
    providerName: provider ? provider.name : null,
    mode: provider ? provider.mode : null,
    sandbox: provider ? provider.mode === 'sandbox' : false,
    collectsCardData: provider ? provider.collectsCardData : false,
    externalGatewayReady: Boolean(
      provider &&
      !provider.collectsCardData &&
      (provider.id === 'kashier'
        ? (cfg.payments.kashierMerchantId && cfg.payments.kashierApiKey)
        : (cfg.payments.apiUrl && cfg.payments.apiKey))
    ),
    walletNumber: cfg.payments.walletNumber || '',
    currency: cfg.payments.currency,
    methods: methods(),
    testCards: provider && provider.testCards ? provider.testCards : undefined
  });

  const find = (txRef) => q('SELECT * FROM plan_payments WHERE tx_ref = ?').get(txRef);

  /** نقطة التفعيل الوحيدة — آمنة للتكرار (idempotent) */
  function settle(txRef, ev) {
    return tx(() => {
      const row = find(txRef);
      if (!row) throw new HttpError(404, 'العملية غير موجودة');
      const iso = new Date().toISOString();

      if (ev.eventId) {
        const ins = q('INSERT OR IGNORE INTO payment_events (provider, event_id, tx_ref, created_at) VALUES (?,?,?,?)').run(row.provider, ev.eventId, txRef, iso);
        if (ins.changes === 0) return { row, changed: false, duplicate: true };
      }
      if (row.status !== 'pending') return { row, changed: false };

      if (ev.status === 'paid') {
        const amountOk = Number.isFinite(ev.amount) && Math.abs(ev.amount - row.amount) < 0.01;
        const currencyOk = Boolean(ev.currency) && ev.currency === row.currency;
        if (!amountOk || !currencyOk) {
          // لا نفعّل الباقة عند أي تعارض — تُراجَع يدويًا وتُسجَّل في سجل المراقبة
          q("UPDATE plan_payments SET status = 'review', provider_ref = COALESCE(NULLIF(?, ''), provider_ref), updated_at = ? WHERE id = ?").run(ev.providerRef || '', iso, row.id);
          pendingRedirectUrls.delete(txRef);
          if (typeof app.logAudit === 'function') {
            app.logAudit(row.user_id, 'payment.amount_mismatch', 'payment', row.id, {
              txRef,
              expectedAmount: row.amount,
              receivedAmount: ev.amount,
              expectedCurrency: row.currency,
              receivedCurrency: ev.currency
            });
          }
          console.error(`[payments] تعارض مبلغ/عملة للعملية ${txRef}: المتوقع ${row.amount} ${row.currency} والمستلم ${ev.amount} ${ev.currency}`);
          return { row: q('SELECT * FROM plan_payments WHERE id = ?').get(row.id), changed: true, mismatch: true };
        }
        const user = q('SELECT * FROM users WHERE id = ?').get(row.user_id);
        const days = row.cycle === 'yearly' ? 365 : 30;
        // التجديد المبكر يضيف على المدة المتبقية بدلًا من إهدارها
        const current = user.plan === row.plan && user.plan_expires_at ? Date.parse(user.plan_expires_at) : 0;
        const start = Math.max(Date.now(), current || 0);
        const startIso = new Date(start).toISOString();
        const endIso = new Date(start + days * DAY_MS).toISOString();
        const nextReceiptNo = row.receipt_no || Number(q('SELECT COALESCE(MAX(receipt_no), 0) + 1 AS n FROM plan_payments').get().n);
        q("UPDATE plan_payments SET status = 'paid', receipt_no = ?, provider_ref = COALESCE(NULLIF(?, ''), provider_ref), period_start = ?, period_end = ?, updated_at = ? WHERE id = ?")
          .run(nextReceiptNo, ev.providerRef || '', startIso, endIso, iso, row.id);
        const autoRenewVal = provider && provider.autoRenewSupported ? 1 : 0;
        q('UPDATE users SET plan = ?, plan_cycle = ?, plan_expires_at = ?, default_pay_method = ?, auto_renew = ? WHERE id = ?')
          .run(row.plan, row.cycle, endIso, row.method, autoRenewVal, row.user_id);
        pendingRedirectUrls.delete(txRef);
      } else {
        const next = ev.status === 'cancelled' ? 'cancelled' : 'failed';
        const upd = q("UPDATE plan_payments SET status = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(next, iso, row.id);
        if (upd.changes > 0 && row.coupon) {
          q('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').run(row.coupon);
        }
        pendingRedirectUrls.delete(txRef);
      }
      return { row: q('SELECT * FROM plan_payments WHERE id = ?').get(row.id), changed: true };
    });
  }

  /** يبدأ عملية دفع: تحقق → حجز ذرّي للكوبون + سجل معلّق → استدعاء المزوّد → تسوية فورية أو تحويل لصفحة الدفع */
  async function checkout({ user, target, cycle, quote, method, body, baseUrl, reserveCoupon = null }) {
    if (!provider) throw new HttpError(503, 'الدفع الإلكتروني غير مُفعّل حاليًا. تواصل مع الدعم.');
    if (!provider.methods.includes(method)) throw bad('طريقة الدفع غير متاحة');

    const idem = body.idempotencyKey == null ? null : String(body.idempotencyKey);
    if (idem !== null && !/^[\w-]{8,64}$/.test(idem)) throw bad('مفتاح منع التكرار غير صالح');

    const checked = provider.validate({ method, input: body });
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const days = cycle === 'yearly' ? 365 : 30;

    // معاملة ذرّية واحدة: فحص idempotency + إلغاء العمليات المعلّقة المنتهية + حجز الكوبون + إدراج العملية قبل أي اتصال شبكي
    const init = tx(() => {
      if (idem) {
        const existing = q('SELECT * FROM plan_payments WHERE user_id = ? AND idem_key = ?').get(user.id, idem);
        if (existing && (existing.status === 'pending' || existing.status === 'paid')) return { row: existing, reused: true, reservedCouponCode: '' };
        // محاولة فاشلة/ملغاة: تُفرَج عن المفتاح ليعاد استخدامه بمحاولة جديدة
        if (existing) q('UPDATE plan_payments SET idem_key = NULL WHERE id = ?').run(existing.id);
      }

      const staleCutoff = new Date(now - PENDING_TTL_MS).toISOString();
      const staleRows = q("SELECT id, tx_ref, coupon FROM plan_payments WHERE user_id = ? AND status = 'pending' AND created_at < ?")
        .all(user.id, staleCutoff);
      if (staleRows.length) {
        q("UPDATE plan_payments SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND status = 'pending' AND created_at < ?")
          .run(iso, user.id, staleCutoff);
        for (const sr of staleRows) {
          if (sr.coupon) {
            q('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').run(sr.coupon);
          }
          pendingRedirectUrls.delete(sr.tx_ref);
        }
      }

      let activeQuote = quote;
      let reservedCouponCode = '';
      if (typeof reserveCoupon === 'function') {
        const resv = reserveCoupon();
        if (resv && resv.quote) activeQuote = resv.quote;
        if (resv && resv.reservedCode) reservedCouponCode = resv.reservedCode;
      }

      const txRef = `OF-PAY-${new Date(now).getUTCFullYear()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      let rowId;
      try {
        rowId = q(`INSERT INTO plan_payments (user_id, tx_ref, plan, cycle, method, amount, vat, discount, coupon, payer_info, status, period_start, period_end, created_at, provider, currency, idem_key, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`).run(
          user.id, txRef, target.id, cycle, method, activeQuote.total, activeQuote.vat, activeQuote.discount, activeQuote.coupon, checked.payerInfo || '',
          iso, new Date(now + days * DAY_MS).toISOString(), iso, provider.id, cfg.payments.currency, idem, iso
        ).lastInsertRowid;
      } catch (e) {
        if (idem && /UNIQUE/i.test(String(e.message))) {
          if (reservedCouponCode) {
            q('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').run(reservedCouponCode);
          }
          return { row: q('SELECT * FROM plan_payments WHERE user_id = ? AND idem_key = ?').get(user.id, idem), reused: true, reservedCouponCode: '' };
        }
        throw e;
      }
      return { rowId, txRef, reused: false, reservedCouponCode };
    });

    if (init.reused) {
      return {
        row: init.row,
        reused: true,
        redirectUrl: init.row && init.row.status === 'pending' ? (pendingRedirectUrls.get(init.row.tx_ref) || null) : null
      };
    }

    const { rowId, txRef, reservedCouponCode } = init;
    const releaseCoupon = () => {
      if (!reservedCouponCode) return;
      try { q('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').run(reservedCouponCode); } catch (_) {}
    };

    const payment = q('SELECT * FROM plan_payments WHERE id = ?').get(rowId);
    let result;
    try {
      const returnUrl = cfg.frontendRouting === 'path'
        ? `${baseUrl}/dashboard/billing?pay_ref=${encodeURIComponent(txRef)}`
        : `${baseUrl}/?pay_ref=${encodeURIComponent(txRef)}#/pay`;
      result = await provider.createCharge({
        payment, user, method, checked,
        returnUrl,
        webhookUrl: `${baseUrl}/api/billing/webhook/${provider.id}`
      });
    } catch (e) {
      q("UPDATE plan_payments SET status = 'failed', updated_at = ? WHERE id = ?").run(new Date().toISOString(), rowId);
      releaseCoupon();
      throw e;
    }
    if (result.providerRef) q('UPDATE plan_payments SET provider_ref = ? WHERE id = ?').run(String(result.providerRef).slice(0, 120), rowId);

    if (result.status === 'paid') {
      settle(txRef, { status: 'paid', amount: payment.amount, currency: payment.currency, providerRef: result.providerRef });
    } else if (result.status === 'failed') {
      settle(txRef, { status: 'failed' });
      throw new HttpError(402, result.message || 'فشلت عملية الدفع، جرّب وسيلة أخرى.');
    } else if (result.redirectUrl) {
      cacheRedirectUrl(txRef, result.redirectUrl);
    }
    return { row: q('SELECT * FROM plan_payments WHERE id = ?').get(rowId), redirectUrl: result.redirectUrl };
  }

  /** استقبال خطاف من البوابة: توقيع صحيح ← تسوية آمنة */
  function handleWebhook(name, rawBody, headers) {
    if (!provider || name !== provider.id) throw new HttpError(404, 'مزوّد غير معروف');
    const ev = provider.parseWebhook({ rawBody, headers });
    if (ev.status === 'ignore' || !ev.txRef) return { ok: true, ignored: true };
    const out = settle(ev.txRef, ev);
    if (out.mismatch) {
      if (typeof app.sendSecurityAlert === 'function') {
        app.sendSecurityAlert({
          severity: 'high',
          title: 'تعارض مبلغ أو عملة في إشعار دفع',
          details: { txRef: ev.txRef, expectedAmount: out.row.amount, receivedAmount: ev.amount, currency: ev.currency }
        }).catch(() => {});
      }
      throw new HttpError(400, 'تعارض مبلغ أو عملة العملية مع السجل المحفوظ', { code: 'PAYMENT_MISMATCH', status: out.row.status });
    }
    return { ok: true, status: out.row.status, duplicate: Boolean(out.duplicate), receiptNo: out.row.receipt_no || null };
  }

  /** تسوية المدفوعات المعلّقة منذ أكثر من ٣٠ دقيقة عبر استعلام البوابة مباشرةً */
  async function reconcilePendingPayments() {
    if (!provider || typeof provider.queryPaymentStatus !== 'function') return { checked: 0, settled: 0 };
    const cutoff = new Date(Date.now() - 30 * 60_000).toISOString();
    const pending = q("SELECT * FROM plan_payments WHERE status = 'pending' AND provider = ? AND created_at < ? LIMIT 25")
      .all(provider.id, cutoff);
    let settled = 0;
    for (const row of pending) {
      try {
        const res = await provider.queryPaymentStatus({ txRef: row.tx_ref, providerRef: row.provider_ref });
        if (res && (res.status === 'paid' || res.status === 'failed' || res.status === 'cancelled')) {
          const out = settle(row.tx_ref, res);
          if (out.changed) settled++;
        }
      } catch (_) {}
    }
    return { checked: pending.length, settled };
  }

  return { provider, active: () => provider, publicConfig, checkout, settle, handleWebhook, reconcilePendingPayments, find };
}

module.exports = { createPayments };
