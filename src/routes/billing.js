'use strict';
// الفوترة والدفع: شباك الدفع، الكوبونات، الخطافات (Webhooks)، حالة العملية، والإيصالات.
// المنطق الحساس (التفعيل/منع التكرار/مطابقة المبلغ) في src/payments/index.js — هنا فقط طبقة HTTP.
const crypto = require('node:crypto');
const { HttpError, bad, oneOf, latin, nowIso } = require('../util');
const { PLANS, GATEWAY_METHODS, calcSubscriptionQuote } = require('../domain');
const { subscriptionReceiptPage } = require('../pages');
const { sendText } = require('../http');

module.exports = (r, app) => {
  const { q, cfg, limiter, cipher, model, payments } = app;
  const reload = async (id) => q('SELECT * FROM users WHERE id = ?').get(id);
  const cycleOf = (body) => (body.cycle === 'yearly' ? 'yearly' : 'monthly');
  const codeOf = (v) => latin(String(v ?? '')).trim().toUpperCase();

  /** عنوان الموقع العام (لروابط العودة والخطافات) — من APP_URL أو من الطلب مع تحقق صارم */
  function baseUrl(req) {
    if (cfg.appUrl) return cfg.appUrl;
    const fwd = (h) => String(req.headers[h] || '').split(',')[0].trim();
    const host = (cfg.trustProxy && fwd('x-forwarded-host')) || req.headers.host || 'localhost';
    const proto = (cfg.trustProxy && fwd('x-forwarded-proto')) || 'http';
    if (!/^[a-z0-9.\-:\[\]]+$/i.test(host) || !/^https?$/.test(proto)) throw new HttpError(400, 'ترويسة مضيف غير صالحة');
    if (cfg.enforcedProd) {
      const allowedHosts = new Set(
        (Array.isArray(cfg.allowedOrigins) ? cfg.allowedOrigins : [])
          .map((entry) => {
            try { return new URL(entry).host.toLowerCase(); } catch { return String(entry || '').trim().toLowerCase(); }
          })
          .filter(Boolean)
      );
      if (!allowedHosts.has(host.toLowerCase())) {
        throw new HttpError(500, 'لم يتم ضبط عنوان التطبيق العام (APP_URL) أو تضمين المضيف ضمن ALLOWED_ORIGINS في بيئة الإنتاج.', { code: 'CONFIG_ERROR' });
      }
    }
    return `${proto}://${host}`;
  }

  /** يجلب الكوبون من قاعدة البيانات ويتحقق من صلاحيته واستخدامه */
  async function loadCoupon(user, code) {
    const c = await q('SELECT * FROM coupons WHERE code = ? AND active = 1').get(code);
    if (!c) throw new HttpError(404, 'كود الخصم غير صالح أو منتهي الصلاحية');
    if (c.expires_at && c.expires_at <= nowIso()) throw new HttpError(404, 'كود الخصم منتهي الصلاحية');
    if (c.max_uses != null && c.used_count >= c.max_uses) throw new HttpError(409, 'استُنفد الحد الأقصى لاستخدام هذا الكوبون');
    if (c.once_per_user && user && (await q("SELECT 1 FROM plan_payments WHERE user_id = ? AND coupon = ? AND status IN ('paid','pending')").get(user.id, code))) {
      throw new HttpError(409, 'تم استخدام هذا الكود من قبل على حسابك');
    }
    return model.couponOf(c);
  }

  // إعدادات الشباك للواجهة (بدون أسرار): المزوّد، الوضع، وسائل الدفع المتاحة
  r.get('/api/billing/config', () => payments.publicConfig(), { auth: false });

  r.get('/api/billing', async ({ user }) => {
    const gateway = payments.publicConfig();
    const [plan, userPayments, couponRows] = await Promise.all([
      model.planOf(user),
      model.paymentsOf(user.id),
      gateway.sandbox
        ? q('SELECT * FROM coupons WHERE active = 1 ORDER BY id ASC').all()
        : Promise.resolve([])
    ]);
    return {
      plan,
      plans: Object.values(PLANS),
      payments: userPayments,
      gateway,
      methods: gateway.methods,
      coupons: couponRows.map(model.couponOf) // أكواد التجربة تظهر في البيئة التجريبية فقط
    };
  });

  r.post('/api/billing/coupon', async ({ body, user, ip }) => {
    if (!(await limiter.hit(`cpn:${ip}`, 20, 60_000))) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    const planId = oneOf(body.plan || 'pro', Object.keys(PLANS), 'الباقة');
    const code = codeOf(body.code);
    if (!code) throw bad('أدخل كود الخصم أولًا');
    const coupon = await loadCoupon(user, code);
    return { ok: true, coupon, quote: calcSubscriptionQuote(planId, cycleOf(body), coupon) };
  }, { auth: false });

  r.post('/api/billing/checkout', async ({ req, user, body }) => {
    const target = PLANS[oneOf(body.plan, Object.keys(PLANS), 'الباقة')];
    const cycle = cycleOf(body);
    await app.checkPlanDowngradeLimits(user, target);

    if (target.id === 'free') { // الباقة المجانية: لا تحصيل
      await q('UPDATE users SET plan = ?, plan_cycle = ?, plan_expires_at = NULL WHERE id = ?').run('free', 'monthly', user.id);
      const fresh = await reload(user.id);
      return { ok: true, status: 'paid', payment: null, plan: await model.planOf(fresh), me: await model.meOf(fresh) };
    }

    const provider = payments.active();
    if (!provider) throw new HttpError(503, 'الدفع الإلكتروني غير مُفعّل حاليًا. تواصل مع الدعم لتفعيل باقتك.', { code: 'PAYMENT_UNAVAILABLE' });
    if (user.is_demo && provider.mode !== 'sandbox') throw new HttpError(403, 'أنشئ حسابًا حقيقيًا لإتمام الدفع', { code: 'DEMO_NO_PAY' });
    if (!user.is_demo && (await app.getPlatformSettings()).require_email_verification === '1' && !user.email_verified_at) {
      throw new HttpError(403, 'يرجى تأكيد بريدك الإلكتروني أولًا قبل إتمام الاشتراك.', { code: 'EMAIL_VERIFICATION_REQUIRED' });
    }
    if (!(await limiter.hit(`pay:${user.id}`, 8, 600_000))) throw new HttpError(429, 'محاولات دفع كثيرة، حاول بعد عدة دقائق');

    const method = oneOf(body.method || 'card', Object.keys(GATEWAY_METHODS), 'طريقة الدفع');
    // نطاق PCI: مع البوابات المستضافة يُرفض أي طلب يحمل بيانات بطاقة
    if (!provider.collectsCardData && ('cardNumber' in body || 'cardCvv' in body || 'cardExpiry' in body)) {
      throw bad('لا تُرسل بيانات البطاقة إلى الخادم؛ ستُدخلها في صفحة البوابة الآمنة.');
    }
    const code = codeOf(body.coupon);
    const quote = calcSubscriptionQuote(target.id, cycle, null); // يُعاد حسابه ذرّيًا مع الكوبون داخل معاملة checkout
    const reserveCoupon = code ? async () => {
      const coupon = await loadCoupon(user, code);
      const upd = await q('UPDATE coupons SET used_count = used_count + 1 WHERE code = ? AND active = 1 AND (max_uses IS NULL OR used_count < max_uses)').run(coupon.code);
      if (upd.changes === 0) throw new HttpError(409, 'استُنفد الحد الأقصى لاستخدام هذا الكوبون');
      return {
        reservedCode: coupon.code,
        quote: calcSubscriptionQuote(target.id, cycle, coupon)
      };
    } : null;

    const out = await payments.checkout({ user, target, cycle, quote, method, body, baseUrl: baseUrl(req), reserveCoupon });
    const fresh = await reload(user.id);
    return {
      ok: true,
      status: out.row.status,
      redirectUrl: out.redirectUrl || null,
      payment: model.paymentOf(out.row),
      plan: await model.planOf(fresh),
      me: await model.meOf(fresh),
      payments: await model.paymentsOf(user.id)
    };
  });

  // استعلام حالة عملية (تستخدمه الواجهة بعد العودة من صفحة البوابة)
  r.get('/api/billing/status/:ref', async ({ user, params }) => {
    const row = await payments.find(params.ref);
    if (!row || row.user_id !== user.id) throw new HttpError(404, 'العملية غير موجودة');
    const fresh = await reload(user.id);
    return { ok: true, status: row.status, payment: model.paymentOf(row), plan: await model.planOf(fresh), me: await model.meOf(fresh), payments: await model.paymentsOf(user.id) };
  });

  // خطاف البوابة: بلا كوكي ولا CSRF — الأمان بتوقيع HMAC على الجسم الخام + منع التكرار + مطابقة المبلغ
  r.post('/api/billing/webhook/:provider', async ({ params, rawBody, req, ip }) => {
    if (!(await limiter.hit(`wh:${ip}`, 240, 60_000))) throw new HttpError(429, 'طلبات كثيرة');
    return await payments.handleWebhook(params.provider, rawBody, req.headers);
  }, { auth: false, webhook: true });

  r.post('/api/billing/auto-renew', async ({ user, body }) => {
    await q('UPDATE users SET auto_renew = ? WHERE id = ?').run(body.autoRenew ? 1 : 0, user.id);
    return {
      plan: await model.planOf(await reload(user.id)),
      autoRenewSupported: false,
      message: 'ملاحظة: الخصم المتكرر التلقائي غير مفعّل مع بوابات الدفع الحالية؛ سيتم تنبيهك بالبريد والإشعارات قبل انتهاء الاشتراك بـ ٣ أيام للتجديد اليدوي.'
    };
  });

  // ---- الإيصالات: رابط موقَّع قصير العمر بمفتاح فرعي مستقل بدل تمرير توكن الجلسة في العنوان ----
  const receiptKey = cfg.receiptKey || cfg.secret;
  const sign = (id, exp) => crypto.createHmac('sha256', receiptKey).update(`receipt:${id}:${exp}`).digest('base64url');
  const validSig = (id, exp, sig) => {
    if (!sig || !(Number(exp) > Date.now() / 1000)) return false;
    const a = Buffer.from(String(sig)), b = Buffer.from(sign(id, Number(exp)));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  r.post('/api/billing/payments/:id/receipt-link', async ({ user, params }) => {
    const id = Number(params.id) || 0;
    const pay = await q('SELECT id, status FROM plan_payments WHERE id = ? AND user_id = ?').get(id, user.id);
    if (!pay) throw new HttpError(404, 'إيصال الدفع غير موجود');
    const exp = Math.floor(Date.now() / 1000) + 600;
    return { url: `/api/billing/payments/${id}/receipt?exp=${exp}&sig=${sign(id, exp)}` };
  });

  r.get('/api/billing/payments/:id/receipt', async ({ user, params, query, res }) => {
    const id = Number(params.id) || 0;
    let pay = user ? await q('SELECT * FROM plan_payments WHERE id = ? AND user_id = ?').get(id, user.id) : null;
    if (!pay && validSig(id, query.exp, query.sig)) pay = await q('SELECT * FROM plan_payments WHERE id = ?').get(id);
    if (!pay) throw new HttpError(404, 'إيصال الدفع غير موجود');
    if (pay.status !== 'paid') throw new HttpError(409, 'الإيصال متاح بعد تأكيد الدفع فقط');
    const rawOwner = await reload(pay.user_id);
    const owner = rawOwner && cipher ? { ...rawOwner, tax_id: cipher.decrypt(rawOwner.tax_id) } : rawOwner;
    sendText(res, 200, subscriptionReceiptPage(pay, owner, await app.getPlatformSettings()), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
  }, { auth: false });
};
