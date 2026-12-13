'use strict';
const { HttpError, oneOf, parseJson } = require('../util');
const { PLANS, sanitizeIntegrations } = require('../domain');
const { PLATFORM_KEYS, PLATFORM_SCHEMAS } = require('../connectors');

module.exports = (r, app) => {
  const { q, connectors, limiter, logAudit } = app;
  const noDemo = (u) => {
    if (u.is_demo) throw new HttpError(403, 'حفظ مفاتيح API الحقيقية متاح للحسابات المسجّلة فقط (أنشئ حسابًا مجانيًا أولًا).');
  };

  /** قائمة المنصات الخمس مع مخطط الحقول وحالة الاتصال وسجل آخر ١٠ مزامنات (دون كشف أي أسرار) */
  r.get('/api/integrations/connections', async ({ user }) => ({
    schemas: PLATFORM_SCHEMAS,
    connections: await connectors.listForUser(user.id),
    syncRuns: connectors.listSyncRuns ? await connectors.listSyncRuns(user.id, 10) : [],
    integrations: sanitizeIntegrations(parseJson(user.integrations, {}))
  }));

  r.get('/api/integrations/sync-runs', async ({ user, query }) => ({
    runs: connectors.listSyncRuns ? await connectors.listSyncRuns(user.id, Number(query.limit) || 10) : []
  }));

  /** حفظ أو تحديث مفاتيح API لمنصة محددة (تُشفّر بـ AES-256-GCM في قاعدة البيانات) */
  r.put('/api/integrations/connections/:platform', async ({ user, params, body, ip }) => {
    noDemo(user);
    if ((await app.getPlatformSettings()).require_email_verification === '1' && !user.email_verified_at) {
      throw new HttpError(403, 'يرجى تأكيد بريدك الإلكتروني أولًا قبل ربط متاجر الأسواق.', { code: 'EMAIL_VERIFICATION_REQUIRED' });
    }
    const platform = oneOf(params.platform, PLATFORM_KEYS, 'المنصة');
    if (!(await limiter.hit(`conn-save:${user.id}`, 30, 600_000))) {
      throw new HttpError(429, 'طلبات كثيرة لتحديث بيانات الربط، انتظر قليلًا');
    }

    const curInts = sanitizeIntegrations(parseJson(user.integrations, {}));
    const plan = await app.model.planOf(user);
    const enableMarket = body?.enabled !== false;
    if (enableMarket) {
      const otherActive = PLATFORM_KEYS.filter((k) => k !== platform && curInts[k]).length;
      if (otherActive >= plan.markets) {
        throw new HttpError(402, `${plan.name} تتيح ربط ${plan.markets} أسواق فقط. رقّ باقتك لربط المزيد.`, { code: 'PLAN_LIMIT' });
      }
    }

    const connection = await connectors.saveConnection(user.id, platform, {
      credentials: body?.credentials || {},
      environment: body?.environment || 'production',
      enabled: enableMarket
    });

    curInts[platform] = enableMarket ? 1 : 0;
    await q('UPDATE users SET integrations = ? WHERE id = ?').run(JSON.stringify(curInts), user.id);

    await logAudit(user.id, 'integration.credentials_saved', 'marketplace', null, {
      platform,
      environment: connection.environment,
      enabled: enableMarket
    }, ip);

    let testResult = null;
    if (body?.testNow) {
      testResult = await connectors.testConnection(user.id, platform);
    }

    let syncResult = null;
    if (body?.syncNow && enableMarket && (!body?.testNow || testResult?.ok)) {
      syncResult = await connectors.syncPlatform(user.id, platform);
      if (syncResult?.ok) {
        await q('UPDATE users SET last_sync_at = ? WHERE id = ?').run(new Date().toISOString(), user.id);
        await logAudit(user.id, 'integration.live_sync', 'marketplace', null, {
          platform,
          importedProducts: syncResult.importedProducts,
          updatedProducts: syncResult.updatedProducts,
          importedOrders: syncResult.importedOrders
        }, ip);
      }
    }

    const connections = await connectors.listForUser(user.id);
    const updatedConn = connections.find((c) => c.platform === platform) || (testResult ? testResult.connection : connection);

    return {
      ok: true,
      connection: updatedConn,
      testResult,
      syncResult,
      integrations: curInts,
      connections,
      syncRuns: connectors.listSyncRuns ? await connectors.listSyncRuns(user.id, 10) : []
    };
  });

  /** اختبار الاتصال الحقيقي بسيرفر المنصة باستخدام المفاتيح المشفرة */
  r.post('/api/integrations/connections/:platform/test', async ({ user, params, ip }) => {
    noDemo(user);
    const platform = oneOf(params.platform, PLATFORM_KEYS, 'المنصة');
    if (!(await limiter.hit(`conn-test:${user.id}`, 20, 600_000))) {
      throw new HttpError(429, 'محاولات كثيرة لاختبار الاتصال، انتظر قليلًا');
    }
    const result = await connectors.testConnection(user.id, platform);
    await logAudit(user.id, 'integration.connection_tested', 'marketplace', null, {
      platform,
      ok: result.ok
    }, ip);
    return {
      ...result,
      connections: await connectors.listForUser(user.id)
    };
  });

  /** سحب ومزامنة المنتجات والطلبات الحقيقية من المنصة مباشرةً */
  r.post('/api/integrations/connections/:platform/sync', async ({ user, params, ip }) => {
    noDemo(user);
    const platform = oneOf(params.platform, PLATFORM_KEYS, 'المنصة');
    if (!(await limiter.hit(`conn-sync:${user.id}`, 15, 600_000))) {
      throw new HttpError(429, 'طلبات مزامنة كثيرة، انتظر قليلًا');
    }
    const result = await connectors.syncPlatform(user.id, platform);
    if (!result.live) {
      throw new HttpError(400, result.reason || 'أضف مفتاح API لهذه المنصة أولًا لبدء سحب البيانات.');
    }
    if (!result.ok) {
      throw new HttpError(502, result.error || 'تعذّر سحب البيانات من المنصة');
    }
    await q('UPDATE users SET last_sync_at = ? WHERE id = ?').run(new Date().toISOString(), user.id);
    await logAudit(user.id, 'integration.live_sync', 'marketplace', null, {
      platform,
      importedProducts: result.importedProducts,
      updatedProducts: result.updatedProducts,
      importedOrders: result.importedOrders
    }, ip);
    return {
      ...result,
      connections: await connectors.listForUser(user.id),
      syncRuns: connectors.listSyncRuns ? await connectors.listSyncRuns(user.id, 10) : [],
      message: `تم سحب البيانات من ${result.name}: +${result.importedProducts} منتج جديد، ${result.updatedProducts} محدّث، +${result.importedOrders} طلب جديد.`
    };
  });

  /** حذف مفاتيح API المشفرة وفصل المنصة بالكامل */
  r.delete('/api/integrations/connections/:platform', async ({ user, params, ip }) => {
    noDemo(user);
    const platform = oneOf(params.platform, PLATFORM_KEYS, 'المنصة');
    await connectors.deleteConnection(user.id, platform);
    const curInts = sanitizeIntegrations(parseJson(user.integrations, {}));
    curInts[platform] = 0;
    await q('UPDATE users SET integrations = ? WHERE id = ?').run(JSON.stringify(curInts), user.id);
    await logAudit(user.id, 'integration.credentials_deleted', 'marketplace', null, { platform }, ip);
    return {
      ok: true,
      integrations: curInts,
      connections: await connectors.listForUser(user.id)
    };
  });

  /** عرض حالة طابور دفع المخزون الثنائي (sync_outbox) ومعالجته يدويًا */
  r.get('/api/integrations/outbox', async ({ user, query }) => ({
    items: connectors.listOutbox ? await connectors.listOutbox(user.id, Number(query.limit) || 20) : []
  }));

  r.post('/api/integrations/outbox/process', async ({ user }) => {
    noDemo(user);
    if (!(await limiter.hit(`outbox-proc:${user.id}`, 15, 600_000))) {
      throw new HttpError(429, 'طلبات معالجة طابور المزامنة كثيرة، انتظر قليلًا ثم حاول مجددًا', { code: 'RATE_LIMITED' });
    }
    const out = connectors.processSyncOutbox
      ? await connectors.processSyncOutbox(20, { userId: user.id })
      : { processed: 0, succeeded: 0, failed: 0 };
    return { ok: true, ...out, items: connectors.listOutbox ? await connectors.listOutbox(user.id, 20) : [] };
  });

  r.post('/api/integrations/outbox/retry', async ({ user, ip }) => {
    noDemo(user);
    if (!(await limiter.hit(`outbox-retry:${user.id}`, 15, 600_000))) {
      throw new HttpError(429, 'طلبات إعادة محاولة المزامنة كثيرة، انتظر قليلًا ثم حاول مجددًا', { code: 'RATE_LIMITED' });
    }
    const now = new Date().toISOString();
    const res = await q("UPDATE sync_outbox SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = '', updated_at = ? WHERE user_id = ? AND status = 'failed'")
      .run(now, now, user.id);
    const retried = Number(res.changes || 0);
    await logAudit(user.id, 'integration.outbox_retry', 'inventory', null, { retried }, ip);
    return { ok: true, retried, items: connectors.listOutbox ? await connectors.listOutbox(user.id, 20) : [] };
  });

  /** طابور مزامنة المخزون اللحظي لمنع البيع الزائد (Anti-Overselling) */
  r.get('/api/integrations/inventory-sync', async ({ user }) => {
    if (!connectors.getInventorySyncOverview) {
      return { stats: { pending: 0, syncedLast24h: 0, failed: 0 }, jobs: [], byProduct: {} };
    }
    return await connectors.getInventorySyncOverview(user.id);
  });

  r.post('/api/integrations/inventory-sync/push-all', async ({ user, ip }) => {
    if (user.is_demo) {
      return {
        ok: true,
        demo: true,
        queued: 0,
        enqueued: 0,
        processed: { processed: 0, synced: 0, retried: 0, failed: 0 },
        message: 'الحساب التجريبي للعرض فقط — اربط حسابك الحقيقي لدفع المخزون مباشرًة للأسواق.',
        ...(connectors.getInventorySyncOverview ? await connectors.getInventorySyncOverview(user.id) : { stats: { pending: 0, syncedLast24h: 0, failed: 0 }, jobs: [], byProduct: {} })
      };
    }
    if (!(await limiter.hit(`inv-push-all:${user.id}`, 10, 600_000))) {
      throw new HttpError(429, 'طلبات دفع مخزون متكررة، انتظر قليلًا ثم حاول مجددًا');
    }
    const res = await connectors.pushAllApprovedInventory(user.id);
    const count = Number(res.queued ?? res.enqueued ?? 0);
    await logAudit(user.id, 'integration.inventory_push_all', 'inventory', null, { queued: count, enqueued: count }, ip);
    return {
      ok: true,
      ...res,
      queued: count,
      enqueued: count,
      ...(await connectors.getInventorySyncOverview(user.id)),
      message: count > 0
        ? `تمت جدولة ومزامنة ${count} عملية تحديث مخزون عبر المنصات المربوطة.`
        : 'لا توجد منتجات مفعّلة للمزامنة التلقائية على منصات مربوطة حاليًا.'
    };
  });

  r.post('/api/integrations/inventory-sync/:jobId/retry', async ({ user, params }) => {
    if (user.is_demo) {
      return { ok: true, demo: true, ...(connectors.getInventorySyncOverview ? await connectors.getInventorySyncOverview(user.id) : {}) };
    }
    const res = await connectors.retryInventorySyncJob(user.id, params.jobId);
    return { ok: true, ...res, ...(await connectors.getInventorySyncOverview(user.id)) };
  });

  /** سحب التسويات والرسوم المالية الحقيقية من المنصة (Amazon SP-API Finances) */
  r.post('/api/integrations/connections/:platform/sync-finances', async ({ user, params, body, ip }) => {
    noDemo(user);
    const platform = oneOf(params.platform, PLATFORM_KEYS, 'المنصة');
    if (!(await limiter.hit(`conn-fin:${user.id}`, 15, 600_000))) {
      throw new HttpError(429, 'طلبات سحب التسويات كثيرة، انتظر قليلًا');
    }
    const res = await connectors.syncFinances(user.id, platform, body?.sinceIso);
    if (!res.ok) {
      throw new HttpError(res.live === false ? 400 : 502, res.error || res.reason || 'تعذّر سحب التسويات المالية من المنصة');
    }
    const matched = Number(res.settledOrders ?? res.matchedOrders ?? 0);
    await logAudit(user.id, 'integration.finances_synced', 'marketplace', null, {
      platform,
      settledOrders: matched,
      matchedOrders: matched,
      feeLinesInserted: res.feeLinesInserted
    }, ip);
    return {
      ...res,
      settledOrders: matched,
      matchedOrders: matched,
      message: `تمت مطابقة ${matched} طلبًا وإدراج ${res.feeLinesInserted} بند رسوم فعلي من ${platform === 'a' ? 'أمازون مصر' : platform}.`
    };
  });

  /** ربط Amazon SP-API بضغطة واحدة عبر LWA OAuth (يستخدم Cookie موقّعة HttpOnly بمفتاح HKDF فرعي مستقل للتحقق من state) */
  const crypto = require('node:crypto');
  const { parseCookies } = require('../http');
  const { deriveSubkey } = require('../security');
  const oauthStateKey = deriveSubkey(app.cfg.secret, 'amazon-oauth-state-v1', 32);
  const MAX_USED_NONCES = 5000;
  const usedOauthNonces = new Map();
  const pruneUsedNonces = (now) => {
    for (const [k, exp] of usedOauthNonces) {
      if (exp <= now) usedOauthNonces.delete(k);
      else break;
    }
    while (usedOauthNonces.size > MAX_USED_NONCES) {
      const oldest = usedOauthNonces.keys().next().value;
      if (oldest !== undefined) usedOauthNonces.delete(oldest);
      else break;
    }
  };

  const safeEqualStr = (a, b) => {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
  };
  const signState = (payload) => {
    const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', oauthStateKey).update(raw).digest('base64url');
    return `${raw}.${sig}`;
  };
  const verifyState = (cookieVal) => {
    if (!cookieVal || typeof cookieVal !== 'string') return null;
    const parts = cookieVal.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const [raw, sig] = parts;
    const expected = crypto.createHmac('sha256', oauthStateKey).update(raw).digest('base64url');
    if (!safeEqualStr(sig, expected)) return null;
    try {
      const obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      if (!obj || Date.now() > Number(obj.exp || 0)) return null;
      return obj;
    } catch { return null; }
  };

  const assertAmazonConnectAllowed = async (u) => {
    if ((await app.getPlatformSettings()).require_email_verification === '1' && !u.email_verified_at) {
      throw new HttpError(403, 'يرجى تأكيد بريدك الإلكتروني أولًا قبل ربط متاجر الأسواق.', { code: 'EMAIL_VERIFICATION_REQUIRED' });
    }
    const curInts = sanitizeIntegrations(parseJson(u.integrations, {}));
    const plan = await app.model.planOf(u);
    const otherActive = PLATFORM_KEYS.filter((k) => k !== 'a' && curInts[k]).length;
    if (otherActive >= plan.markets) {
      throw new HttpError(402, `${plan.name} تتيح ربط ${plan.markets} أسواق فقط. رقّ باقتك لربط المزيد.`, { code: 'PLAN_LIMIT' });
    }
  };

  r.get('/api/integrations/amazon/oauth/start', async ({ user, res }) => {
    noDemo(user);
    await assertAmazonConnectAllowed(user);
    if (!(await limiter.hit(`amz-oauth-start:${user.id}`, 15, 600_000))) {
      throw new HttpError(429, 'طلبات ربط أمازون كثيرة، انتظر قليلًا ثم حاول مجددًا', { code: 'RATE_LIMITED' });
    }
    const appId = app.cfg.amazonAppId;
    if (!appId || !app.cfg.amazonClientId || !app.cfg.amazonClientSecret) {
      throw new HttpError(503, 'لم يتم تفعيل ربط Amazon OAuth الموحّد على الخادم بعد (أضف AMAZON_SP_APP_ID و AMAZON_LWA_CLIENT_ID/SECRET). يمكنك إدخال المفاتيح يدويًا.');
    }
    const nonce = crypto.randomBytes(24).toString('base64url');
    const signed = signState({ nonce, userId: user.id, tokenVer: Number(user.token_ver || 0), exp: Date.now() + 600_000 });
    const secure = app.cfg.secureCookie ? '; Secure' : '';
    res.setHeader('Set-Cookie', `of_amz_state=${signed}; Path=/api/integrations/amazon/oauth; HttpOnly; SameSite=Lax; Max-Age=600${secure}`);
    const base = (app.cfg.appUrl || 'http://localhost:3000').replace(/\/+$/, '');
    const redirectUri = `${base}/api/integrations/amazon/oauth/callback`;
    const authUrl = `https://sellercentral.amazon.eg/apps/authorize/consent?application_id=${encodeURIComponent(appId)}&state=${encodeURIComponent(nonce)}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    return { ok: true, authUrl };
  });

  r.get('/api/integrations/amazon/oauth/callback', async ({ req, res, query, ip }) => {
    if (!(await limiter.hit(`amz-oauth-cb:${ip}`, 20, 600_000))) {
      throw new HttpError(429, 'محاولات تفويض أمازون كثيرة، انتظر قليلًا', { code: 'RATE_LIMITED' });
    }
    const cookies = parseCookies(req.headers.cookie);
    const stateObj = verifyState(cookies.of_amz_state);
    const secure = app.cfg.secureCookie ? '; Secure' : '';
    res.setHeader('Set-Cookie', `of_amz_state=; Path=/api/integrations/amazon/oauth; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);

    const code = String(query.spapi_oauth_code || '').trim();
    const state = String(query.state || '').trim();
    const sellerId = String(query.selling_partner_id || '').trim();
    if (!stateObj || !state || !safeEqualStr(stateObj.nonce, state)) {
      throw new HttpError(400, 'رمز التحقق (OAuth State) غير صالح أو منتهي الصلاحية');
    }
    pruneUsedNonces(Date.now());
    if (usedOauthNonces.has(stateObj.nonce)) {
      throw new HttpError(400, 'تم استخدام رمز التحقق (OAuth State) بالفعل؛ أعد بدء الربط.');
    }
    // اشتراط وجود جلسة نشطة مطابقة تمامًا لنفس الحساب الذي بدأ عملية الربط
    const activeUser = await app.session.read(req);
    if (!activeUser || Number(activeUser.id) !== Number(stateObj.userId)) {
      throw new HttpError(403, 'تعارض أو غياب جلسة الحساب الحالي مع طلب تفويض أمازون؛ سجّل الدخول وأعد المحاولة من نفس الحساب.');
    }
    const targetUser = await q("SELECT * FROM users WHERE id = ? AND status = 'active' AND is_demo = 0").get(stateObj.userId);
    if (!targetUser || Number(targetUser.token_ver || 0) !== Number(stateObj.tokenVer)) {
      throw new HttpError(403, 'الحساب غير متاح أو تم إبطال الجلسة التي بدأت ربط أمازون');
    }
    await assertAmazonConnectAllowed(targetUser);
    if (!code || !sellerId) {
      throw new HttpError(400, 'بيانات التفويض من أمازون غير مكتملة');
    }
    // حجز nonce للاستخدام الواحد فقط بعد التحقق من الجلسة والبيانات وقبل استبدال الرمز
    usedOauthNonces.set(stateObj.nonce, Number(stateObj.exp) || (Date.now() + 600_000));
    const base = (app.cfg.appUrl || 'http://localhost:3000').replace(/\/+$/, '');
    const redirectUri = `${base}/api/integrations/amazon/oauth/callback`;
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: app.cfg.amazonClientId,
      client_secret: app.cfg.amazonClientSecret
    });
    const tokRes = await app.cfg.fetch('https://api.amazon.com/auth/o2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000)
    });
    const tokJson = await tokRes.json().catch(() => ({}));
    if (!tokRes.ok || !tokJson.refresh_token) {
      throw new HttpError(502, `تعذّر استبدال رمز تفويض أمازون: ${tokJson.error_description || tokRes.status}`);
    }

    await connectors.saveConnection(stateObj.userId, 'a', {
      credentials: {
        sellerId,
        marketplaceId: 'ARBP9OOSHTCHU',
        clientId: app.cfg.amazonClientId,
        refreshToken: tokJson.refresh_token
      },
      environment: 'production',
      enabled: true
    });
    const curInts = sanitizeIntegrations(parseJson(targetUser.integrations, {}));
    curInts.a = 1;
    await q('UPDATE users SET integrations = ? WHERE id = ?').run(JSON.stringify(curInts), stateObj.userId);
    await logAudit(stateObj.userId, 'integration.amazon_oauth_connected', 'marketplace', null, { sellerId }, ip);

    const targetUrl = `${app.appUrlPath('/dashboard/integrations')}?amazon=connected`;
    res.writeHead(302, { Location: targetUrl, 'Cache-Control': 'no-store' });
    res.end();
  }, { auth: false });
};
