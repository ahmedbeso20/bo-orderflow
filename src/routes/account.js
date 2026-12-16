'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const {
  verifyPassword, hashPassword, generateTotpSecret, verifyTotpCode,
  buildTotpUri, generateRecoveryCodes, normalizeRecoveryCode
} = require('../auth');
const { getLoginRedirect } = require('../rbac');
const { HttpError, bad, text, phone, email, password, oneOf, latin, nowIso, parseJson } = require('../util');
const { PLANS, INTEGRATION_KEYS, sanitizeIntegrations, NOTIFICATION_KEYS } = require('../domain');
const { generateQrSvg } = require('../qr');
const { seedDemo } = require('../seed');

const MARKET_KEYS = ['a', 'n', 'j', 't', 'k'];
const DAY_MS = 86400_000;

/** CRC32 table and zero-dependency ZIP archive writer (deflate via node:zlib) */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = ((((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate())) & 0xFFFF;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034B50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014B50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054B50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

module.exports = (r, app) => {
  const { q, tx, cfg, limiter, cipher, session, mailer, notify, logAudit, logPiiAccess, model, connectors, getPlatformSettings, sms } = app;
  const reload = async (id) => q('SELECT * FROM users WHERE id = ?').get(id);
  const noDemo = (u) => { if (u.is_demo) throw new HttpError(403, 'هذا الإجراء غير متاح في الحساب التجريبي', { code: 'DEMO_RESTRICTED' }); };
  const PENDING_2FA_TTL_MS = 30 * 60_000;
  const pendingTotpIssuedAt = new Map();
  const markPendingTotp = (uid) => {
    if (pendingTotpIssuedAt.has(uid)) pendingTotpIssuedAt.delete(uid);
    pendingTotpIssuedAt.set(uid, Date.now());
    if (pendingTotpIssuedAt.size > 5000) {
      const oldest = pendingTotpIssuedAt.keys().next().value;
      if (oldest !== undefined) pendingTotpIssuedAt.delete(oldest);
    }
  };
  const cleanupUploadFilesForUsers = async (userIds) => {
    const ids = (Array.isArray(userIds) ? userIds : [userIds]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return;
    if (typeof app.deleteUserUploadFiles === 'function') {
      try { await app.deleteUserUploadFiles(ids); return; } catch (_) {}
    }
    try {
      const uploadsDir = path.resolve(cfg.uploadsDir);
      const phs = ids.map(() => '?').join(',');
      const rows = await q(`SELECT filename FROM user_uploads WHERE user_id IN (${phs})`).all(...ids);
      for (const row of rows) {
        const name = String(row.filename || '');
        if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp|gif)$/i.test(name)) continue;
        const full = path.resolve(uploadsDir, name);
        if (full.startsWith(uploadsDir + path.sep)) {
          try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (_) {}
        }
      }
    } catch (_) {}
  };

  /** كل ما تحتاجه الواجهة عند الفتح في طلب واحد */
  r.get('/api/bootstrap', async ({ user }) => {
    await model.enforcePlanExpiry(user);
    const [plat, conns, seedOrder, seedProd, me, metaData, products, payments] = await Promise.all([
      getPlatformSettings(),
      connectors.listForUser(user.id),
      q("SELECT 1 FROM orders WHERE user_id = ? AND source = 'seed' LIMIT 1").get(user.id),
      q("SELECT 1 FROM products WHERE user_id = ? AND source = 'seed' LIMIT 1").get(user.id),
      model.meOf(user),
      model.meta(user),
      model.productsOf(user.id),
      model.paymentsOf(user.id)
    ]);
    const hasSeedData = Boolean(seedOrder || seedProd);
    return {
      me,
      settings: model.settingsOf(user),
      ...metaData,
      products,
      ai: parseJson(user.ai_cache, {}),
      payments,
      marketplaceSchemas: connectors.PLATFORM_SCHEMAS,
      marketplaceConnections: conns,
      hasActiveConnection: conns.some((c) => c.configured && c.enabled),
      hasSeedData,
      piiRetentionDays: Math.max(1, Number(plat.pii_retention_days || cfg.piiRetentionDays || 30)),
      requireEmailVerification: plat.require_email_verification === '1',
      smsEnabled: Boolean(sms && sms.configured)
    };
  });

  async function verifyCurrentTotpWithReplay(cur, rawCode, { allowRecovery = false } = {}) {
    const code = String(rawCode || '').trim();
    if (!code) return { ok: false };
    const secret = cipher.decrypt(cur.totp_secret_enc);
    const step = verifyTotpCode(secret, code);
    if (step) {
      const upd = await q('UPDATE users SET totp_last_step = ? WHERE id = ? AND COALESCE(totp_last_step, 0) < ?').run(step, cur.id, step);
      if (upd.changes !== 1) {
        throw new HttpError(401, 'تم استخدام رمز المصادقة الثنائية هذا بالفعل؛ انتظر الرمز التالي.', { code: 'REPLAY_2FA' });
      }
      return { ok: true, step, usedRecovery: false };
    }
    if (allowRecovery) {
      const normRec = normalizeRecoveryCode(code);
      if (normRec.length >= 8) {
        const recs = await q('SELECT id, code_hash FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL').all(cur.id);
        for (const rec of recs) {
          if (await verifyPassword(normRec, rec.code_hash)) {
            const upd = await q('UPDATE totp_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(nowIso(), rec.id);
            if (upd.changes !== 1) continue;
            return { ok: true, step: 0, usedRecovery: true };
          }
        }
      }
    }
    return { ok: false };
  }

  async function requireSensitiveReauth(user, body, actionLabel = 'تعديل بيانات الحساب الحساسة') {
    if (!(await limiter.hit(`settings-reauth:${user.id}`, 10, 900_000))) {
      throw new HttpError(429, 'محاولات تحقق كثيرة، انتظر قليلًا ثم حاول مجددًا.', { code: 'RATE_LIMITED' });
    }
    const cur = await reload(user.id);
    const curPass = String(body.currentPassword ?? body.password ?? '');
    if (!curPass || !(await verifyPassword(curPass, cur.pass_hash))) {
      throw new HttpError(403, `أدخل كلمة المرور الحالية لتأكيد ${actionLabel}`, { code: 'REAUTH_REQUIRED' });
    }
    if (cur.totp_enabled === 1 && cur.totp_secret_enc) {
      const check = await verifyCurrentTotpWithReplay(cur, body.totpCode || body.code || body.otp, { allowRecovery: false });
      if (!check.ok) {
        throw new HttpError(401, `أدخل رمز المصادقة الثنائية الصحيح لتأكيد ${actionLabel}`, { code: '2FA_REQUIRED' });
      }
    }
  }

  r.put('/api/settings', async ({ user, body, res, ip }) => {
    const f = {};
    if (body.storeName !== undefined) f.store_name = text(body.storeName, 'اسم المتجر', { min: 2, max: 60 });
    if (body.taxId !== undefined) {
      const cleanTax = latin(text(body.taxId, 'الرقم الضريبي', { max: 20, optional: true }));
      if (!/^[0-9\- ]*$/.test(cleanTax)) throw bad('الرقم الضريبي: أرقام وشرطات فقط');
      f.tax_id = cleanTax ? cipher.encrypt(cleanTax) : '';
      f.tax_id_hash = cleanTax ? cipher.blindIndex(cleanTax) : '';
    }
    if (body.instaPayHandle !== undefined) {
      const cleanIpa = text(body.instaPayHandle, 'عنوان InstaPay', { max: 60, optional: true });
      f.instapay = cleanIpa ? cipher.encrypt(cleanIpa) : '';
    }
    let changingContact = false;
    let phoneChanged = false;
    let emailChanged = false;
    if (!user.is_demo) { // الموبايل والبريد هما بيانات الدخول، فلا تُعدَّل في الحساب التجريبي
      if (body.storePhone !== undefined) {
        f.phone = phone(body.storePhone);
        if (f.phone !== user.phone) {
          f.phone_verified_at = null;
          changingContact = true;
          phoneChanged = true;
        }
      }
      if (body.storeEmail !== undefined) {
        f.email = email(body.storeEmail);
        if ((f.email || null) !== (user.email || null)) {
          f.email_verified_at = null;
          changingContact = true;
          emailChanged = true;
        }
      }
    }
    if (changingContact) {
      await requireSensitiveReauth(user, body, 'تعديل البريد الإلكتروني أو رقم الموبايل');
    }
    if (f.phone && (await q('SELECT 1 FROM users WHERE phone = ? AND id <> ?').get(f.phone, user.id))) throw new HttpError(409, 'رقم الموبايل مستخدم في حساب آخر');
    if (f.email && (await q('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(f.email, user.id))) throw new HttpError(409, 'البريد الإلكتروني مستخدم في حساب آخر');
    const keys = Object.keys(f); // أسماء الأعمدة ثابتة أعلاه فقط
    if (keys.length) {
      const setClauses = keys.map((k) => `${k} = ?`);
      if (changingContact) setClauses.push('token_ver = token_ver + 1');
      await q(`UPDATE users SET ${setClauses.join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), user.id);
    }
    const fresh = await reload(user.id);
    if (changingContact) {
      session.issue(res, fresh);
      await logAudit(user.id, 'security.contact_changed', 'user', user.id, { phoneChanged, emailChanged }, ip);
    }
    return { settings: model.settingsOf(fresh), me: await model.meOf(fresh) };
  });

  // إرسال رمز تأكيد البريد الإلكتروني
  r.post('/api/account/verify-email/send', async ({ user, body }) => {
    noDemo(user);
    if (!(await limiter.hit(`vmail:${user.id}`, 5, 600_000))) throw new HttpError(429, 'طلبات كثيرة، انتظر قليلًا');
    let targetEmail = user.email;
    if (body && body.email) {
      targetEmail = email(body.email);
      if (targetEmail !== (user.email || null)) {
        await requireSensitiveReauth(user, body, 'تغيير البريد الإلكتروني');
        if (targetEmail && (await q('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(targetEmail, user.id))) {
          throw new HttpError(409, 'البريد الإلكتروني مستخدم في حساب آخر');
        }
        await q('UPDATE users SET email = ?, email_verified_at = NULL WHERE id = ?').run(targetEmail, user.id);
      }
    }
    if (!targetEmail) throw bad('أضف بريدك الإلكتروني أولًا في إعدادات المتجر');
    const { token } = await app.issueOneTimeToken(user.id, 'verify_email', 24 * 3600_000, targetEmail);
    await mailer.send({
      to: targetEmail,
      subject: 'تأكيد البريد الإلكتروني — OrderFlow',
      type: 'verify_email',
      token,
      url: app.appUrlPath(`/verify-email?token=${token}`),
      text: `رمز تأكيد بريدك الإلكتروني في OrderFlow هو: ${token}`
    });
    return { ok: true, email: targetEmail, ...(!cfg.enforcedProd ? { devToken: token } : {}) };
  });

  // تأكيد البريد الإلكتروني لحساب مسجّل الدخول
  r.post('/api/account/verify-email/confirm', async ({ user, body }) => {
    noDemo(user);
    const row = await app.consumeOneTimeToken(body.token, 'verify_email', async (tokenRow) => {
      if (tokenRow.user_id !== user.id) throw bad('الرمز غير مخصص لهذا الحساب');
      const cur = await reload(user.id);
      if (!tokenRow.target || !cur.email || cur.email.toLowerCase() !== tokenRow.target.toLowerCase()) {
        throw bad('الرمز لم يعد مطابقًا لبريدك الإلكتروني الحالي');
      }
    });
    const now = nowIso();
    await q('UPDATE users SET email_verified_at = ? WHERE id = ?').run(now, row.user_id);
    const fresh = await reload(user.id);
    return { ok: true, me: await model.meOf(fresh), settings: model.settingsOf(fresh) };
  });

  // توثيق رقم الموبايل عبر SMS OTP
  r.post('/api/account/verify-phone/send', async ({ user }) => {
    noDemo(user);
    if (!user.phone) throw bad('أضف رقم موبايلك أولًا في إعدادات المتجر');
    const out = await app.issuePhoneOtp(user.id, user.phone, 'رمز تأكيد رقم موبايلك في OrderFlow');
    return { ok: true, phone: user.phone, expiresAt: out.expiresAt, ...(!cfg.enforcedProd ? { devOtp: out.code } : {}) };
  });

  r.post('/api/account/verify-phone/confirm', async ({ user, body }) => {
    noDemo(user);
    await app.verifyPhoneOtp(user.phone, body.code || body.otp, user.id);
    const now = nowIso();
    await q('UPDATE users SET phone_verified_at = ? WHERE id = ?').run(now, user.id);
    await notify(user.id, 'ok', 'تم توثيق رقم موبايلك بنجاح ✓', 'يمكنك الآن استخدام رقم الموبايل لاستعادة كلمة المرور والتنبيهات الهامة.', '#/set');
    const fresh = await reload(user.id);
    return { ok: true, me: await model.meOf(fresh), settings: model.settingsOf(fresh) };
  });

  // المصادقة الثنائية (2FA - TOTP) لحسابات المالك والمشرفين والتجار
  r.get('/api/account/2fa/status', async ({ user }) => {
    const remainingRecovery = (await q('SELECT COUNT(*) n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL').get(user.id)).n;
    return {
      enabled: Boolean(user.totp_enabled),
      mandatory: user.role === 'owner' || user.role === 'moderator',
      recommended: user.role === 'owner' || user.role === 'moderator',
      remainingRecoveryCodes: remainingRecovery
    };
  });

  r.post('/api/account/2fa/setup', async ({ user, body }) => {
    noDemo(user);
    const cur = await reload(user.id);
    if (cur.totp_enabled === 1) {
      if (!(await limiter.hit(`2fa-setup:${user.id}`, 6, 600_000))) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
      const pwOk = Boolean(body.password && (await verifyPassword(String(body.password), cur.pass_hash)));
      if (!pwOk) {
        throw new HttpError(403, 'المصادقة الثنائية مفعّلة بالفعل. أدخل كلمة المرور الحالية ورمز المصادقة الثنائية الحالي لإعادة الإعداد.', { code: '2FA_ALREADY_ENABLED' });
      }
      const totpRes = await verifyCurrentTotpWithReplay(cur, body.totpCode || body.code || body.otp, { allowRecovery: false });
      if (!totpRes.ok) {
        throw new HttpError(403, 'المصادقة الثنائية مفعّلة بالفعل. أدخل رمز المصادقة الثنائية الحالي الصحيح لإعادة الإعداد.', { code: '2FA_ALREADY_ENABLED' });
      }
    }
    const secret = generateTotpSecret();
    // نخزّن السر الجديد في عمود معلّق فقط دون تعطيل 2FA الحالي أو المساس بـ totp_secret_enc
    await q('UPDATE users SET totp_pending_secret_enc = ? WHERE id = ?').run(cipher.encrypt(secret), user.id);
    markPendingTotp(user.id);
    const otpauthUri = buildTotpUri({
      secret,
      accountName: cur.email || cur.phone || `user-${cur.id}`,
      issuer: 'OrderFlow'
    });
    return {
      ok: true,
      secret,
      otpauthUri,
      qrSvg: generateQrSvg(otpauthUri, {
        pixelSize: 220,
        margin: 4,
        darkColor: '#000000',
        lightColor: '#ffffff',
        errorCorrectionLevel: 'M'
      })
    };
  });

  r.post('/api/account/2fa/enable', async ({ user, body, res, ip }) => {
    noDemo(user);
    if (!(await limiter.hit(`2fa-enable:${user.id}`, 10, 900_000))) {
      throw new HttpError(429, 'محاولات تفعيل كثيرة، انتظر ١٥ دقيقة ثم حاول مجددًا.', { code: 'RATE_LIMITED' });
    }
    const cur = await reload(user.id);
    if (!cur.totp_pending_secret_enc) throw bad('ابدأ إعداد المصادقة الثنائية أولًا للحصول على المفتاح');
    const issuedAt = pendingTotpIssuedAt.get(user.id);
    if (issuedAt !== undefined && Date.now() - issuedAt > PENDING_2FA_TTL_MS) {
      await q("UPDATE users SET totp_pending_secret_enc = '' WHERE id = ?").run(user.id);
      pendingTotpIssuedAt.delete(user.id);
      throw bad('انتهت صلاحية إعداد المصادقة الثنائية (٣٠ دقيقة). يرجى بدء الإعداد مجددًا.');
    }
    const secret = cipher.decrypt(cur.totp_pending_secret_enc);
    const code = String(body.code || body.totpCode || body.otp || '').trim();
    const step = verifyTotpCode(secret, code);
    if (!step) {
      throw bad('رمز التحقق غير صحيح. تأكد من إدخال الرمز المكوّن من ٦ أرقام من تطبيق المصادقة.');
    }
    if (cur.totp_enabled === 0 && step <= Number(cur.totp_last_step || 0)) {
      throw bad('تم استخدام هذا الرمز بالفعل، انتظر الرمز التالي.');
    }

    // توليد ١٠ أكواد استرداد ذات استخدام واحد وتخزين هاش scrypt فقط
    const recoveryCodes = generateRecoveryCodes(10);
    const hashes = await Promise.all(recoveryCodes.map((c) => hashPassword(normalizeRecoveryCode(c))));
    const now = nowIso();
    await tx(async () => {
      await q("UPDATE users SET totp_secret_enc = totp_pending_secret_enc, totp_pending_secret_enc = '', totp_enabled = 1, totp_last_step = ?, token_ver = token_ver + 1 WHERE id = ?").run(step, user.id);
      await q('DELETE FROM totp_recovery_codes WHERE user_id = ?').run(user.id);
      const ins = q('INSERT INTO totp_recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)');
      for (const h of hashes) await ins.run(user.id, h, now);
    });
    pendingTotpIssuedAt.delete(user.id);

    await logAudit(user.id, 'security.2fa_enabled', 'user', user.id, { role: user.role }, ip);
    const fresh = await reload(user.id);
    // ترقية الجلسة الحالية وإبطال جميع الجلسات الأقدم بعد تفعيل 2FA
    session.issue(res, fresh);
    if (fresh.role === 'owner' && app.trackOwnerLoginIp) {
      await app.trackOwnerLoginIp(fresh, ip);
    }
    return {
      ok: true,
      totpEnabled: true,
      recoveryCodes,
      me: await model.meOf(fresh),
      settings: model.settingsOf(fresh),
      redirectTo: getLoginRedirect(fresh)
    };
  });

  r.post('/api/account/2fa/disable', async ({ user, body, res, ip }) => {
    noDemo(user);
    if (user.role === 'owner' || user.role === 'moderator') {
      throw new HttpError(403, 'المصادقة الثنائية إلزامية لحسابات المالك والمشرفين ولا يمكن تعطيلها.', { code: '2FA_MANDATORY_FOR_STAFF' });
    }
    if (!(await limiter.hit(`2fa-dis:${user.id}`, 6, 600_000))) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    if (!(await verifyPassword(String(body.password ?? ''), user.pass_hash))) {
      throw new HttpError(403, 'كلمة المرور الحالية غير صحيحة');
    }
    const cur = await reload(user.id);
    if (cur.totp_enabled && cur.totp_secret_enc) {
      const check = await verifyCurrentTotpWithReplay(cur, body.code || body.totpCode || body.otp, { allowRecovery: false });
      if (!check.ok) {
        throw new HttpError(401, 'أدخل رمز المصادقة الثنائية الصحيح لتعطيل الحماية');
      }
    }
    await tx(async () => {
      await q("UPDATE users SET totp_enabled = 0, totp_secret_enc = '', totp_pending_secret_enc = '', totp_last_step = 0, token_ver = token_ver + 1 WHERE id = ?").run(user.id);
      await q('DELETE FROM totp_recovery_codes WHERE user_id = ?').run(user.id);
    });
    pendingTotpIssuedAt.delete(user.id);
    await logAudit(user.id, 'security.2fa_disabled', 'user', user.id, { role: user.role }, ip);
    const fresh = await reload(user.id);
    session.issue(res, fresh);
    return { ok: true, totpEnabled: false, me: await model.meOf(fresh), settings: model.settingsOf(fresh) };
  });

  // حذف البيانات التجريبية فقط (source = 'seed') دون المساس بالبيانات اليدوية أو المتصلة بالأسواق
  r.delete('/api/account/seed-data', async ({ user, ip }) => {
    const out = await tx(async () => {
      const delOrders = (await q("DELETE FROM orders WHERE user_id = ? AND source = 'seed'").run(user.id)).changes;
      const delProducts = (await q("DELETE FROM products WHERE user_id = ? AND source = 'seed'").run(user.id)).changes;
      const delCustomers = (await q(`DELETE FROM customers WHERE user_id = ? AND id NOT IN (
        SELECT DISTINCT customer_id FROM orders WHERE user_id = ? AND customer_id IS NOT NULL
      )`).run(user.id, user.id)).changes;
      return { deletedOrders: delOrders, deletedProducts: delProducts, deletedCustomers: delCustomers };
    });
    await logAudit(user.id, 'account.seed_data_deleted', 'user', user.id, out, ip);
    return { ok: true, ...out, ...(await model.meta(await reload(user.id))) };
  });

  // تصدير جميع بيانات التاجر في ملف ZIP (قانون حماية البيانات الشخصية ١٥١ لسنة ٢٠٢٠)
  r.get('/api/account/export', async ({ user, res, ip }) => {
    noDemo(user);
    if (!(await limiter.hit(`export-data:${user.id}`, 2, 86400_000))) {
      throw new HttpError(429, 'يمكنك تصدير نسخة كاملة من بياناتك مرتين كحد أقصى يوميًا.', { code: 'RATE_LIMITED' });
    }
    const profile = {
      ...(await model.meOf(user)),
      settings: model.settingsOf(user),
      exportedAt: nowIso()
    };
    const products = await model.productsOf(user.id);
    const orders = (await q('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC').all(user.id)).map(model.orderOf);
    const customers = (await q('SELECT * FROM customers WHERE user_id = ? ORDER BY id DESC').all(user.id)).map(model.customerOf);
    const payments = await model.paymentsOf(user.id);
    const notifications = (await q('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC').all(user.id)).map(model.notificationOf);
    const payouts = (await q('SELECT * FROM payouts WHERE user_id = ? ORDER BY id DESC').all(user.id)).map((p) => ({
      ...p,
      handle: cipher ? cipher.decrypt(p.handle) : String(p.handle || '')
    }));
    const supportTickets = await q('SELECT * FROM support_tickets WHERE user_id = ? ORDER BY id DESC').all(user.id);
    const serviceRequests = await q('SELECT * FROM service_requests WHERE user_id = ? ORDER BY id DESC').all(user.id);
    const inventoryBatches = await q('SELECT * FROM inventory_batches WHERE user_id = ? ORDER BY id DESC').all(user.id);
    const merchantExpenses = await q('SELECT * FROM merchant_expenses WHERE user_id = ? ORDER BY id DESC').all(user.id);
    const marketFeeRules = await q('SELECT * FROM market_fee_rules WHERE user_id = ? ORDER BY id DESC').all(user.id);
    const orderFeeLines = await q('SELECT * FROM order_fee_lines WHERE user_id = ? ORDER BY id DESC').all(user.id);
    const productImages = await q('SELECT * FROM product_images WHERE user_id = ? ORDER BY id DESC').all(user.id);

    const zipBuf = buildZip([
      { name: 'profile.json', content: JSON.stringify(profile, null, 2) },
      { name: 'products.json', content: JSON.stringify(products, null, 2) },
      { name: 'orders.json', content: JSON.stringify(orders, null, 2) },
      { name: 'customers.json', content: JSON.stringify(customers, null, 2) },
      { name: 'payments.json', content: JSON.stringify(payments, null, 2) },
      { name: 'notifications.json', content: JSON.stringify(notifications, null, 2) },
      { name: 'payouts.json', content: JSON.stringify(payouts, null, 2) },
      { name: 'support_tickets.json', content: JSON.stringify(supportTickets, null, 2) },
      { name: 'service_requests.json', content: JSON.stringify(serviceRequests, null, 2) },
      { name: 'inventory_batches.json', content: JSON.stringify(inventoryBatches, null, 2) },
      { name: 'merchant_expenses.json', content: JSON.stringify(merchantExpenses, null, 2) },
      { name: 'market_fee_rules.json', content: JSON.stringify(marketFeeRules, null, 2) },
      { name: 'order_fee_lines.json', content: JSON.stringify(orderFeeLines, null, 2) },
      { name: 'product_images.json', content: JSON.stringify(productImages, null, 2) }
    ]);

    await logAudit(user.id, 'account.data_export', 'user', user.id, { orders: orders.length, customers: customers.length, products: products.length }, ip);
    if (logPiiAccess) {
      await logPiiAccess({
        actorId: user._impersonatedBy || user.id,
        ownerUserId: user.id,
        action: 'account_export_zip',
        targetType: 'account',
        targetId: user.id,
        count: orders.length + customers.length,
        ip
      });
    }

    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="orderflow-export-${user.id}.zip"`,
      'Content-Length': zipBuf.length,
      'Cache-Control': 'no-store'
    });
    res.end(zipBuf);
  });

  // طلب حذف الحساب مع مهلة سماح ١٤ يومًا قبل الحذف النهائي وأرشفة الفواتير الضريبية مجهولة الهوية
  r.post('/api/account/delete', async ({ user, body, ip }) => {
    noDemo(user);
    if (user.role === 'owner') {
      throw new HttpError(403, 'لا يمكن حذف حساب مالك المنصة لحماية استمرارية النظام.', { code: 'OWNER_PROTECTED' });
    }
    if (user.role === 'moderator') {
      throw new HttpError(403, 'تتم إدارة وحذف حسابات المشرفين عبر مالك المنصة فقط.', { code: 'STAFF_PROTECTED' });
    }
    if (!(await limiter.hit(`delreq:${user.id}`, 5, 600_000))) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    if (!(await verifyPassword(String(body.password ?? ''), user.pass_hash))) {
      throw new HttpError(403, 'كلمة المرور غير صحيحة');
    }
    const cur = await reload(user.id);
    if (cur.totp_enabled && cur.totp_secret_enc) {
      const check = await verifyCurrentTotpWithReplay(cur, body.code || body.totpCode || body.otp, { allowRecovery: true });
      if (!check.ok) {
        throw new HttpError(401, 'أدخل رمز المصادقة الثنائية الصحيح لتأكيد طلب حذف الحساب', { code: '2FA_REQUIRED' });
      }
    }
    const now = nowIso();
    const scheduled = new Date(Date.now() + 14 * DAY_MS).toISOString();
    await q('UPDATE users SET deletion_requested_at = ? WHERE id = ?').run(now, user.id);
    await logAudit(user.id, 'account.deletion_requested', 'user', user.id, { scheduledDeletionAt: scheduled }, ip);
    await notify(user.id, 'warning', 'تم جدولة حذف الحساب بعد ١٤ يومًا', 'يمكنك إلغاء طلب حذف الحساب في أي وقت خلال ١٤ يومًا من صفحة الإعدادات.', '#/set');
    const fresh = await reload(user.id);
    return {
      ok: true,
      deletionRequestedAt: now,
      scheduledDeletionAt: scheduled,
      me: await model.meOf(fresh)
    };
  });

  r.post('/api/account/delete/cancel', async ({ user, ip }) => {
    noDemo(user);
    await q('UPDATE users SET deletion_requested_at = NULL WHERE id = ?').run(user.id);
    await logAudit(user.id, 'account.deletion_cancelled', 'user', user.id, {}, ip);
    const fresh = await reload(user.id);
    return { ok: true, me: await model.meOf(fresh) };
  });

  r.put('/api/settings/integrations', async ({ user, body }) => {
    const key = oneOf(body.key, INTEGRATION_KEYS, 'الربط');
    const on = body.on ? 1 : 0;
    const cur = sanitizeIntegrations(parseJson(user.integrations, {}));
    const plan = await model.planOf(user);
    if (on && MARKET_KEYS.includes(key) && MARKET_KEYS.filter((k) => k !== key && cur[k]).length >= plan.markets) {
      throw new HttpError(402, `${plan.name} تتيح ربط ${plan.markets} أسواق فقط. رقّ باقتك لربط المزيد.`, { code: 'PLAN_LIMIT' });
    }
    cur[key] = on;
    await q('UPDATE users SET integrations = ? WHERE id = ?').run(JSON.stringify(cur), user.id);
    return { integrations: cur };
  });

  r.put('/api/settings/notifications', async ({ user, body }) => {
    const key = oneOf(body.key, NOTIFICATION_KEYS, 'التنبيه');
    const cur = parseJson(user.notifications, {});
    cur[key] = body.on ? 1 : 0;
    await q('UPDATE users SET notifications = ? WHERE id = ?').run(JSON.stringify(cur), user.id);
    return { notifications: cur };
  });

  // نقطة الربط مع المنصات: تسحب البيانات الحقيقية لكل منصة مربوطة بـ API وتزامن العناصر المعتمدة
  r.post('/api/sync', async ({ user }) => {
    if (!(await limiter.hit(`sync:${user.id}`, 10, 600_000))) {
      throw new HttpError(429, 'طلبات مزامنة كثيرة، انتظر قليلًا ثم حاول مجددًا.', { code: 'RATE_LIMITED' });
    }
    const markets = MARKET_KEYS.filter((k) => parseJson(user.integrations, {})[k]);
    if (!markets.length) throw new HttpError(409, 'فعّل ربط سوق واحد على الأقل من صفحة التكاملات أولًا');
    const now = nowIso();
    const names = { a: 'أمازون مصر', n: 'نون مصر', j: 'جوميا', t: 'ترينديول', k: 'كنز مصر' };

    const liveResults = [];
    for (const m of markets) {
      const res = await connectors.syncPlatform(user.id, m);
      if (res && res.live) liveResults.push(res);
    }

    await q('UPDATE users SET last_sync_at = ? WHERE id = ?').run(now, user.id);
    const prodCount = (await q("SELECT COUNT(*) n FROM products WHERE user_id = ? AND approval_status = 'approved'").get(user.id)).n;
    const totalStock = (await q("SELECT COALESCE(SUM(stock), 0) n FROM products WHERE user_id = ? AND approval_status = 'approved'").get(user.id)).n;
    const pendingApprovalProducts = (await q("SELECT COUNT(*) n FROM products WHERE user_id = ? AND approval_status = 'pending'").get(user.id)).n;
    const lowStock = (await q("SELECT COUNT(*) n FROM products WHERE user_id = ? AND approval_status = 'approved' AND stock <= 5").get(user.id)).n;
    const pendingOrders = (await q("SELECT COUNT(*) n FROM orders WHERE user_id = ? AND approval_status = 'approved' AND status = 0").get(user.id)).n;
    const liveByKey = new Map(liveResults.map((x) => [x.platform, x]));
    const marketDetails = markets.map((m) => {
      const live = liveByKey.get(m);
      if (live) {
        return {
          key: m,
          name: names[m] || m,
          mode: 'live_api',
          ok: live.ok,
          status: live.ok ? `مزامنة API حية (+${live.importedProducts} منتج، +${live.importedOrders} طلب)` : `خطأ API: ${live.error}`,
          syncedAt: now
        };
      }
      return { key: m, name: names[m] || m, mode: 'local', ok: true, status: 'متصل ومزامَن محليًا', syncedAt: now };
    });
    const importedTotal = liveResults.reduce((s, r) => s + (r.importedProducts || 0) + (r.importedOrders || 0), 0);
    return {
      lastSyncAt: now,
      markets,
      products: prodCount,
      stock: totalStock,
      totalStock,
      orders: pendingOrders,
      pendingApprovalProducts,
      lowStock,
      pendingOrders,
      marketDetails,
      liveResults,
      connections: await connectors.listForUser(user.id),
      message: liveResults.length
        ? `تمت المزامنة الحية عبر ${liveResults.length} منصة API (${importedTotal} عنصر جديد) — إجمالي ${prodCount} منتجًا و${pendingOrders} طلبًا.`
        : `تمت مزامنة ${prodCount} منتجًا معتمدًا (${totalStock} قطعة) و${pendingOrders} طلبًا معتمدًا بنجاح عبر ${markets.length} منصات.`
    };
  });

  // مركز الإشعارات
  r.get('/api/notifications', async ({ user }) => {
    const list = (await q('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(user.id)).map(model.notificationOf);
    const unreadCount = (await q('SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(user.id)).n;
    return { notifications: list, unreadCount, counts: await model.counts(user.id) };
  });

  r.post('/api/notifications/read-all', async ({ user }) => {
    await q('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(nowIso(), user.id);
    return { ok: true, unreadCount: 0, counts: await model.counts(user.id) };
  });

  r.post('/api/notifications/:id/read', async ({ user, params }) => {
    await q('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?').run(nowIso(), Number(params.id) || 0, user.id);
    return { ok: true, counts: await model.counts(user.id) };
  });

  r.delete('/api/notifications/:id', async ({ user, params }) => {
    await q('DELETE FROM notifications WHERE id = ? AND user_id = ?').run(Number(params.id) || 0, user.id);
    return { ok: true, counts: await model.counts(user.id) };
  });

  // مركز المساعدة وتذاكر الدعم الفني
  r.get('/api/support/tickets', async ({ user }) => {
    const tickets = await q('SELECT * FROM support_tickets WHERE user_id = ? ORDER BY id DESC LIMIT 30').all(user.id);
    return { tickets };
  });

  r.post('/api/support/tickets', async ({ user, body }) => {
    noDemo(user);
    if (!(await limiter.hit(`support:${user.id}`, 10, 3600_000))) {
      throw new HttpError(429, 'تجاوزت الحد المسموح لتذاكر الدعم الفني (١٠ تذاكر في الساعة). حاول لاحقًا.', { code: 'RATE_LIMITED' });
    }
    const subject = text(body.subject, 'موضوع التذكرة', { min: 3, max: 140 });
    const message = text(body.message, 'تفاصيل المشكلة أو الاستفسار', { min: 5, max: 2000 });
    const now = nowIso();
    const info = await q('INSERT INTO support_tickets (user_id, name, contact, subject, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, user.store_name, user.email || user.phone, subject, message, 'open', now);
    await notify(user.id, 'info', `تم استلام تذكرة الدعم #${info.lastInsertRowid}`, `الموضوع: ${subject} — سيقوم فريق دعم OrderFlow بالرد عليك قريبًا.`, '#/help');
    await mailer.send({
      to: (await getPlatformSettings()).support_email || 'support@orderflow.eg',
      subject: `[تذكرة دعم #${info.lastInsertRowid}] ${subject} — ${user.store_name}`,
      type: 'contact',
      text: `المتجر: ${user.store_name} (${user.email || user.phone})\nالموضوع: ${subject}\n\n${message}`
    });
    return { ok: true, ticket: await q('SELECT * FROM support_tickets WHERE id = ?').get(info.lastInsertRowid) };
  });

  async function checkPlanDowngradeLimits(user, target) {
    const used = (await model.planOf(user)).used;
    if (target.products != null && used > target.products) {
      throw new HttpError(409, `لديك ${used} منتجًا والحد في ${target.name} هو ${target.products}. احذف الزائد أولًا.`);
    }
    const active = MARKET_KEYS.filter((k) => parseJson(user.integrations, {})[k]).length;
    if (active > target.markets) {
      throw new HttpError(409, `${target.name} تتيح ${target.markets} أسواق فقط. افصل سوقًا من صفحة التكاملات أولًا.`);
    }
  }

  // تغيير الباقة المباشر (محفوظ للتوافق مع الاختبارات والترقية السريعة)
  r.post('/api/plan', async ({ user, body }) => {
    noDemo(user);
    if (!cfg.allowPlanSelfService) throw new HttpError(402, 'الدفع الإلكتروني غير مُفعّل بعد، تواصل معنا لتفعيل الباقة.', { code: 'PAYMENT_REQUIRED' });
    const target = PLANS[oneOf(body.plan, Object.keys(PLANS), 'الباقة')];
    const cycle = body.cycle === 'yearly' ? 'yearly' : 'monthly';
    await checkPlanDowngradeLimits(user, target);
    const expiresAt = target.id === 'free' ? null : new Date(Date.now() + (cycle === 'yearly' ? 365 : 30) * DAY_MS).toISOString();
    await q('UPDATE users SET plan = ?, plan_cycle = ?, plan_expires_at = ? WHERE id = ?').run(target.id, cycle, expiresAt, user.id);
    return { plan: await model.planOf(await reload(user.id)) };
  });

  app.checkPlanDowngradeLimits = checkPlanDowngradeLimits;

  r.post('/api/demo/reset', async ({ user }) => {
    if (!user.is_demo) throw new HttpError(403, 'متاح للحساب التجريبي فقط');
    await cleanupUploadFilesForUsers([user.id]);
    try { await q('DELETE FROM user_uploads WHERE user_id = ?').run(user.id); } catch (_) {}
    await seedDemo(app, user.id);
    return { ok: true };
  });

  r.post('/api/account/password', async ({ user, body, res, ip }) => {
    noDemo(user);
    if (!(await limiter.hit(`pw:${user.id}`, 5, 600_000))) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
    const cur = await reload(user.id);
    if (!(await verifyPassword(String(body.current ?? ''), cur.pass_hash))) throw new HttpError(403, 'كلمة المرور الحالية غير صحيحة');
    if (cur.totp_enabled === 1 && cur.totp_secret_enc) {
      const check = await verifyCurrentTotpWithReplay(cur, body.totpCode || body.code || body.otp, { allowRecovery: false });
      if (!check.ok) {
        throw new HttpError(401, 'أدخل رمز المصادقة الثنائية الصحيح لتأكيد تغيير كلمة المرور', { code: '2FA_REQUIRED' });
      }
    }
    const hash = await hashPassword(password(body.next, cur.phone));
    await q('UPDATE users SET pass_hash = ?, token_ver = token_ver + 1 WHERE id = ?').run(hash, user.id);
    await logAudit(user.id, 'security.password_change', 'user', user.id, { role: user.role }, ip);
    session.issue(res, await reload(user.id)); // تنتهي الجلسات الأخرى ونُبقي هذه
    return { ok: true };
  });

  r.delete('/api/account', async ({ user, body, res, ip }) => {
    if (user.role === 'owner') {
      throw new HttpError(403, 'لا يمكن حذف حساب مالك المنصة من قاعدة البيانات لحماية استمرارية النظام.', { code: 'OWNER_PROTECTED' });
    }
    if (user.role === 'moderator') {
      throw new HttpError(403, 'تتم إدارة وحذف حسابات المشرفين عبر مالك المنصة فقط.', { code: 'STAFF_PROTECTED' });
    }
    if (!user.is_demo) {
      if (!(await limiter.hit(`pw:${user.id}`, 5, 600_000))) throw new HttpError(429, 'محاولات كثيرة، حاول بعد قليل');
      const cur = await reload(user.id);
      if (!(await verifyPassword(String(body.password ?? ''), cur.pass_hash))) throw new HttpError(403, 'كلمة المرور غير صحيحة');
      if (cur.totp_enabled && cur.totp_secret_enc) {
        const check = await verifyCurrentTotpWithReplay(cur, body.code || body.totpCode || body.otp, { allowRecovery: true });
        if (!check.ok) {
          throw new HttpError(401, 'أدخل رمز المصادقة الثنائية الصحيح لتأكيد حذف الحساب', { code: '2FA_REQUIRED' });
        }
      }
      const now = nowIso();
      await cleanupUploadFilesForUsers([user.id]);
      const archivedCount = await tx(async () => {
        const pays = await q('SELECT * FROM plan_payments WHERE user_id = ?').all(user.id);
        for (const p of pays) {
          await q(`INSERT INTO anonymized_payments (receipt_no, tx_ref, plan, cycle, amount, discount, currency, method, status, paid_at, created_at, anonymized_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(p.receipt_no || null, p.tx_ref, p.plan, p.cycle, p.amount, p.discount || 0, p.currency || 'EGP', p.method, p.status, p.updated_at || p.created_at, p.created_at, now);
        }
        await logAudit(user.id, 'security.account_delete', 'user', user.id, {
          storeName: user.store_name,
          email: user.email || '',
          anonymizedPayments: pays.length
        }, ip);
        await q('DELETE FROM users WHERE id = ?').run(user.id);
        return pays.length;
      });
      session.clear(res);
      return { ok: true, anonymizedPayments: archivedCount };
    }
    await cleanupUploadFilesForUsers([user.id]);
    await q('DELETE FROM users WHERE id = ?').run(user.id); // تُحذف بيانات الحساب التجريبي تلقائيًا
    session.clear(res);
    return { ok: true };
  });
};
