'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { load } = require('./config');
const { openDb, backupDatabase, listBackups, uploadBackupToS3, testS3Connection } = require('./db');
const { createStorage } = require('./storage');
const { createSession, hashPasswordSync, requireOwner, requireModerator, requirePermission, requireAdmin } = require('./auth');
const { ROLES, requiredRoleForPath, canAccessPanel } = require('./rbac');
const { createModel, normalizePhoneForIndex } = require('./model');
const { createRouter, createLimiter, createSqliteLimiter, createStatic, readBody, clientIp, sendJson, sendText, securityHeaders } = require('./http');
const { HttpError, phone, email, clean, esc, nowIso, parseJson } = require('./util');
const { createFieldCipher, sanitizePayload } = require('./security');
const { createPayments } = require('./payments');
const { createMailer } = require('./mailer');
const { createSms } = require('./sms');
const { createConnectors } = require('./connectors');
const { createCouriers } = require('./couriers');
const { createLogger } = require('./logger');
const { sendSecurityAlert, trackOwnerLoginIp } = require('./alerts');
const pkg = require('../package.json');

const SECURITY_LIMIT_PREFIXES = [
  'login-', '2fa-', 'reg:', 'forgot-', 'reset-', 'contact:', 'otp-', 'export-',
  'verify-resend:', 'demo:', 'bulk-exp:', 'wh-courier:', 'amz-oauth', 'outbox-proc:',
  'prod-import:', 'pw:', 'vmail:', 'delreq:', 'cpn:', 'pay:', 'wh:', 'ai:', 'upload:',
  'support:', 'sync:', 'settings-reauth:', '2fa-enable:', 'verify-email:', 'settle-imp:',
  'backup:', 'consult:', 'svc:', 'alert-fail-', 'alert-sent-', 'conn-', 'courier-',
  'awb-', 'inv-push-all:'
];
const isSecurityLimitKey = (key) => SECURITY_LIMIT_PREFIXES.some((p) => String(key || '').startsWith(p));

/** يضمن وجود حساب المالك الوحيد فقط (1 Owner Max — محمي بفهرس فريد في قاعدة البيانات) */
async function ensureSingleOwner(cfg, q) {
  if (!cfg.ownerPassword || (!cfg.ownerPhone && !cfg.ownerEmail)) {
    const existingOwner = await q("SELECT id FROM users WHERE role = 'owner'").get();
    if (!existingOwner) {
      console.warn('[security] تنبيه: لم يُضبط متغير OWNER_PASSWORD — تم تخطي إنشاء حساب المالك. عيّن OWNER_PASSWORD (12 حرفًا على الأقل) أو ALLOW_DEV_DEFAULT_OWNER=1 في التطوير المحلي.');
    }
    return;
  }
  let explicitPh = '';
  if (cfg.ownerPhone) {
    try { explicitPh = phone(cfg.ownerPhone); } catch { explicitPh = clean(cfg.ownerPhone); }
  }
  let explicitMail = null;
  if (cfg.ownerEmail) {
    try { explicitMail = email(cfg.ownerEmail); } catch { explicitMail = null; }
  }
  const ph = explicitPh || '01099990000';
  const mail = explicitMail || 'owner@orderflow.eg';
  const ownerName = clean(cfg.ownerName) || 'مالك منصة OrderFlow';

  const existingOwner = await q("SELECT * FROM users WHERE role = 'owner'").get();
  if (existingOwner) {
    // لا نعيد كتابة كلمة مرور المالك عند كل تشغيل إلا عند تفعيل OWNER_FORCE_RESET=1 صراحةً
    if (cfg.ownerForceReset) {
      const hash = hashPasswordSync(cfg.ownerPassword);
      await q("UPDATE users SET phone = ?, email = ?, pass_hash = ?, store_name = ?, full_name = ?, status = 'active', token_ver = token_ver + 1 WHERE id = ?")
        .run(ph, mail, hash, ownerName, ownerName, existingOwner.id);
    }
    return;
  }

  const hash = hashPasswordSync(cfg.ownerPassword);

  const matchPh = cfg.hasExplicitOwnerPhone === false ? '' : explicitPh;
  const matchMail = cfg.hasExplicitOwnerEmail === false ? null : explicitMail;
  let byCred = null;
  if (matchPh && matchMail) {
    byCred = await q('SELECT * FROM users WHERE phone = ? OR (email IS NOT NULL AND email = ?)').get(matchPh, matchMail);
  } else if (matchPh) {
    byCred = await q('SELECT * FROM users WHERE phone = ?').get(matchPh);
  } else if (matchMail) {
    byCred = await q('SELECT * FROM users WHERE email IS NOT NULL AND email = ?').get(matchMail);
  }
  if (byCred) {
    await q("UPDATE users SET phone = ?, email = ?, pass_hash = ?, store_name = ?, full_name = ?, role = 'owner', status = 'active', plan = 'business' WHERE id = ?")
      .run(ph, mail, hash, ownerName, ownerName, byCred.id);
    return;
  }

  await q(`INSERT INTO users (phone, email, pass_hash, store_name, full_name, role, status, plan, created_at)
     VALUES (?, ?, ?, ?, ?, 'owner', 'active', 'business', ?)`)
    .run(ph, mail, hash, ownerName, ownerName, nowIso());
}

/** ينشئ حساب مشرف افتراضي عند تهيئة MODERATOR_PASSWORD أو في بيئة المعاينة فقط (دون تجاوز حسابات المشرفين الحالية) */
async function ensureDefaultModerator(cfg, q) {
  if (!cfg.moderatorPassword || (!cfg.moderatorPhone && !cfg.moderatorEmail)) return;
  const existingMod = await q("SELECT id FROM users WHERE role = 'moderator' LIMIT 1").get();
  if (existingMod) return;

  let ph = '';
  try { ph = cfg.moderatorPhone ? phone(cfg.moderatorPhone) : '01088880000'; } catch { ph = clean(cfg.moderatorPhone) || '01088880000'; }
  let mail = null;
  try { mail = cfg.moderatorEmail ? email(cfg.moderatorEmail) : 'moderator@orderflow.eg'; } catch { mail = 'moderator@orderflow.eg'; }
  const modName = clean(cfg.moderatorName) || 'مشرف منصة OrderFlow';

  const conflict = await q('SELECT id FROM users WHERE phone = ? OR (email IS NOT NULL AND email = ?)').get(ph, mail);
  if (conflict) return;

  const fullModPerms = JSON.stringify({
    view_pending_clients: true,
    approve_clients: true,
    reject_clients: true,
    review_products_orders: true
  });
  const hash = hashPasswordSync(cfg.moderatorPassword);
  await q(`INSERT INTO users (phone, email, pass_hash, store_name, full_name, role, status, permissions, plan, created_at)
     VALUES (?, ?, ?, ?, ?, 'moderator', 'active', ?, 'business', ?)`)
    .run(ph, mail, hash, modName, modName, fullModPerms, nowIso());
}

/** صفحة 404 Not Found حقيقية تُعاد من الخادم مباشرةً عند محاولة الدخول المباشر إلى مسار لوحة المالك أو المشرف دون صلاحية */
function renderServer404Html(badPath) {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>404 — الصفحة غير موجودة | OrderFlow</title>
  <link rel="stylesheet" href="/css/app.css">
</head>
<body style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--tx)">
  <main style="max-width:520px;width:100%;text-align:center">
    <div class="card" style="padding:48px 32px">
      <div style="font-size:64px;font-weight:900;color:var(--pr);line-height:1;font-family:var(--font-mono)">404</div>
      <h1 style="font-size:24px;margin:16px 0 8px;color:var(--tx)">الصفحة المطلوبة غير موجودة</h1>
      <p class="mu" style="margin-bottom:24px;font-size:15px">المسار <code dir="ltr">${esc(badPath)}</code> غير متاح أو ربما تم نقله.</p>
      <a class="btn btn-ac" href="/">العودة إلى الصفحة الرئيسية</a>
    </div>
  </main>
</body>
</html>`;
}

/** المسارات المسموح بها مؤقتًا عند فرض تفعيل المصادقة الثنائية للمالك أو المشرف */
function isAllowedDuring2faSetup(method, pathname) {
  if (method === 'GET' && pathname === '/api/auth/me') return true;
  if (method === 'POST' && pathname === '/api/auth/logout') return true;
  if (pathname.startsWith('/api/account/2fa/')) return true;
  return false;
}

function createApp(overrides = {}) {
  const startedAtMs = Date.now();
  const cfg = load(overrides);
  const store = openDb(cfg.dbFile, cfg);
  const storage = createStorage(cfg);
  const logger = createLogger(cfg);
  const memLimiter = createLimiter();
  const sqliteLimiter = createSqliteLimiter(store.q);

  // محدّد مركّب: المفاتيح الأمنية الحساسة دائمة في قاعدة البيانات، وحد api:<ip> العام سريع في الذاكرة
  const limiter = {
    async hit(key, max, windowMs) {
      return isSecurityLimitKey(key) ? sqliteLimiter.hit(key, max, windowMs) : memLimiter.hit(key, max, windowMs);
    },
    async reset(key) {
      if (isSecurityLimitKey(key)) return sqliteLimiter.reset(key);
      memLimiter.reset(key);
    },
    async size() {
      return memLimiter.size() + (await sqliteLimiter.size());
    },
    async purge() {
      return sqliteLimiter.purge();
    },
    stop() {
      memLimiter.stop();
      sqliteLimiter.stop();
    }
  };

  let closed = false;
  let lastDecryptAlertMs = 0;
  let appRef = null;
  const cipher = createFieldCipher(cfg.encryptionKey || cfg.secret, {
    onDecryptFailure() {
      const now = Date.now();
      if (!closed && appRef && (now - lastDecryptAlertMs >= 10 * 60_000)) {
        lastDecryptAlertMs = now;
        sendSecurityAlert(appRef, {
          severity: 'critical',
          title: 'عدم تطابق مفتاح تشفير البيانات (DATA_ENCRYPTION_KEY mismatch)',
          details: { hint: 'تحقق من DATA_ENCRYPTION_KEY فورًا' }
        }).catch(() => {});
      }
    }
  });

  const session = createSession(cfg, store.q);
  const mailer = createMailer(cfg);
  const sms = createSms(cfg);

  if (cfg.enforcedProd && !mailer.configured) {
    console.warn('[mailer] تحذير إنتاج: لم يُضبط أي مزود بريد إلكتروني (Resend أو SMTP أو Mail Webhook) — لن تصل رسائل التأكيد والتنبيهات.');
  }
  if (cfg.enforcedProd && !store.isPg && (!cfg.backupEncryptionKey || cfg.backupEncryptionKey.length < 32)) {
    console.warn('[backup] تحذير إنتاج: لم يُضبط BACKUP_ENCRYPTION_KEY (32 حرفًا على الأقل) — النسخ الاحتياطية ستُحفظ بدون تشفير.');
  }
  if (cfg.enforcedProd && !cfg.turnstileSecretKey) {
    console.warn('[turnstile] تحذير إنتاج: لم يُضبط TURNSTILE_SECRET_KEY — التحقق الأمني (CAPTCHA) غير مفعّل على نماذج التسجيل والاستعادة والتواصل.');
  }

  const CRITICAL_NOTIF_LINKS = new Set(['#/owner/security', '#/pay', '#/set', '#/help', '#/']);
  const OPTIONAL_NOTIF_CATS = new Set(['s', 'o', 'f', 'w']);
  const notify = async (userId, type, title, body = '', link = '', opts = {}) => {
    try {
      const notifType = type || 'info';
      const safeLink = String(link || '');
      const isCritical = Boolean(opts?.critical) || notifType === 'error' || notifType === 'ok' || CRITICAL_NOTIF_LINKS.has(safeLink);
      const prefKey = opts?.category && OPTIONAL_NOTIF_CATS.has(opts.category) ? opts.category : null;
      if (!isCritical && prefKey) {
        const uRow = await store.q('SELECT notifications FROM users WHERE id = ?').get(userId);
        if (uRow && uRow.notifications) {
          const prefs = parseJson(uRow.notifications, {});
          if (prefs[prefKey] === 0 || prefs[prefKey] === false) return false;
        }
      }
      await store.q('INSERT INTO notifications (user_id, type, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(userId, notifType, String(title || '').slice(0, 200), String(body || '').slice(0, 600), safeLink, nowIso());
      return true;
    } catch (_) {
      return false;
    }
  };

  const logAudit = async (actorId, action, targetType = '', targetId = null, details = {}, ip = '') => {
    const actor = actorId ? await store.q('SELECT id, store_name, full_name, email, role FROM users WHERE id = ?').get(actorId) : null;
    const actorName = actor ? (actor.full_name || actor.store_name || '') : 'النظام';
    const actorEmail = actor ? (actor.email || '') : '';
    const actorRole = actor ? (actor.role || 'owner') : 'system';
    const info = await store.q(`INSERT INTO audit_log
      (admin_id, actor_name, actor_email, actor_role, action, target_type, target_id, details, ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(actor ? actor.id : null, actorName, actorEmail, actorRole, String(action), String(targetType || ''), targetId == null ? null : Number(targetId), JSON.stringify(details || {}), String(ip || ''), nowIso());
    return Number(info.lastInsertRowid);
  };

  /** TASK 9: تسجيل كل عملية وصول لبيانات المشترين الحساسة (Amazon DPP) */
  const logPiiAccess = async ({ actorId, ownerUserId, action, targetType = '', targetId = null, count = 1, ip = '' }) => {
    try {
      await store.q(`INSERT INTO pii_access_log (actor_id, owner_user_id, action, target_type, target_id, count, ip, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          actorId == null ? null : Number(actorId),
          ownerUserId == null ? null : Number(ownerUserId),
          String(action || 'view'),
          String(targetType || ''),
          targetId == null ? null : Number(targetId),
          Math.max(1, Number(count) || 1),
          String(ip || ''),
          nowIso()
        );
    } catch (_) {}
  };

  let platformSettingsCache = null;
  let platformSettingsExpiresAt = 0;

  const getPlatformSettings = async () => {
    if (platformSettingsCache && Date.now() < platformSettingsExpiresAt) {
      return { ...platformSettingsCache };
    }
    const rows = await store.q('SELECT key, value FROM platform_settings').all();
    const out = {
      platform_name: 'OrderFlow',
      platform_legal_name: cfg.platformLegalName || 'OrderFlow لتقنيات التجارة الإلكترونية',
      platform_tax_id: cfg.platformTaxId || '',
      support_email: 'support@orderflow.eg',
      support_phone: '+20 100 000 0000',
      registration_open: '1',
      require_client_approval: '1',
      require_email_verification: cfg.enforcedProd ? '1' : '0',
      pii_retention_days: String(cfg.piiRetentionDays || 30),
      maintenance_notice: '',
      first_started_at: '',
      last_backup_at: '',
      last_backup_file: '',
      last_backup_upload_status: '',
      last_backup_uploaded_at: '',
      last_backup_s3_key: '',
      last_backup_encrypted: '0'
    };
    for (const row of rows) {
      if ((row.key === 'platform_tax_id' || row.key === 'platform_legal_name') && !row.value && out[row.key]) {
        continue;
      }
      out[row.key] = row.value;
    }
    platformSettingsCache = out;
    platformSettingsExpiresAt = Date.now() + 30_000;
    return { ...out };
  };

  const setPlatformSetting = async (key, value) => {
    await store.q(`INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(String(key), String(value ?? ''), nowIso());
    platformSettingsCache = null;
    platformSettingsExpiresAt = 0;
  };

  const runStartupMigrations = async () => {
    await store.ready;
    if (closed) return;

    if (store.isPg || (cfg.dbFile && cfg.dbFile !== ':memory:')) {
      try {
        const existingStart = await store.q("SELECT value FROM platform_settings WHERE key = 'first_started_at'").get();
        if (!existingStart || !existingStart.value) {
          await setPlatformSetting('first_started_at', nowIso());
        }
      } catch (err) {
        logger.error('first_started_at_init_error', { error: err?.message || String(err) });
      }
    }

    await ensureSingleOwner(cfg, store.q);
    await ensureDefaultModerator(cfg, store.q);

    // تعبئة الفهرس الأعمى tax_id_hash تلقائيًا لأي عملاء سابقين لديهم رقم ضريبي مشفّر قبل الترحيل 9
    try {
      const missingTaxHash = await store.q("SELECT id, tax_id FROM users WHERE tax_id <> '' AND (tax_id_hash IS NULL OR tax_id_hash = '')").all();
      for (const row of missingTaxHash) {
        try {
          const plainTax = cipher.decrypt(row.tax_id, { strict: true });
          const h = plainTax ? cipher.blindIndex(plainTax) : '';
          if (h) await store.q('UPDATE users SET tax_id_hash = ? WHERE id = ?').run(h, row.id);
        } catch (err) {
          logger.error('tax_id_hash_migration_row_skipped', { userId: row.id, error: err?.message || String(err) });
        }
      }
    } catch (err) {
      logger.error('tax_id_hash_migration_error', { error: err?.message || String(err) });
    }

    // TASK 7 #4: ترحيل idempotent مرة واحدة عند التشغيل لتشفير بيانات المشترين النصية القديمة وتعبئة phone_hash
    try {
      await store.tx(async () => {
        const readFieldStrict = (raw) => {
          const str = String(raw || '');
          if (!str) return { plain: '', encrypted: false, raw: '' };
          if (str.startsWith('enc:v1:')) {
            const plain = cipher.decrypt(str, { strict: true });
            return { plain, encrypted: true, raw: str };
          }
          return { plain: str, encrypted: false, raw: str };
        };

        const plainOrders = await store.q(
          `SELECT id, customer, phone, address, phone_hash FROM orders
           WHERE (customer <> '' AND customer NOT LIKE 'enc:v1:%')
              OR (phone <> '' AND phone NOT LIKE 'enc:v1:%')
              OR (address <> '' AND address NOT LIKE 'enc:v1:%')
              OR (phone <> '' AND (phone_hash IS NULL OR phone_hash = ''))`
        ).all();
        for (const o of plainOrders) {
          try {
            const cust = readFieldStrict(o.customer);
            const phField = readFieldStrict(o.phone);
            const addr = readFieldStrict(o.address);
            const pHash = phField.plain ? cipher.blindIndex(normalizePhoneForIndex(phField.plain)) : '';
            await store.q('UPDATE orders SET customer = ?, phone = ?, address = ?, phone_hash = ? WHERE id = ?')
              .run(
                cust.encrypted ? cust.raw : (cust.plain ? cipher.encrypt(cust.plain) : ''),
                phField.encrypted ? phField.raw : (phField.plain ? cipher.encrypt(phField.plain) : ''),
                addr.encrypted ? addr.raw : (addr.plain ? cipher.encrypt(addr.plain) : ''),
                pHash,
                o.id
              );
          } catch (err) {
            logger.error('pii_startup_migration_row_skipped', { table: 'orders', id: o.id, error: err?.message || String(err) });
          }
        }

        const plainCustomers = await store.q(
          `SELECT id, user_id, name, phone, email, address, phone_hash FROM customers
           WHERE (name <> '' AND name NOT LIKE 'enc:v1:%')
              OR (phone <> '' AND phone NOT LIKE 'enc:v1:%')
              OR (email <> '' AND email NOT LIKE 'enc:v1:%')
              OR (address <> '' AND address NOT LIKE 'enc:v1:%')
              OR (phone <> '' AND (phone_hash IS NULL OR phone_hash = ''))`
        ).all();
        for (const c of plainCustomers) {
          try {
            const nameF = readFieldStrict(c.name);
            const phField = readFieldStrict(c.phone);
            const emailF = readFieldStrict(c.email);
            const addr = readFieldStrict(c.address);
            let pHash = phField.plain ? cipher.blindIndex(normalizePhoneForIndex(phField.plain)) : '';
            if (pHash) {
              const dup = await store.q('SELECT id FROM customers WHERE user_id = ? AND phone_hash = ? AND id <> ?').get(c.user_id, pHash, c.id);
              if (dup) pHash = '';
            }
            await store.q('UPDATE customers SET name = ?, phone = ?, email = ?, address = ?, phone_hash = ? WHERE id = ?')
              .run(
                nameF.encrypted ? nameF.raw : (nameF.plain ? cipher.encrypt(nameF.plain) : ''),
                phField.encrypted ? phField.raw : (phField.plain ? cipher.encrypt(phField.plain) : ''),
                emailF.encrypted ? emailF.raw : (emailF.plain ? cipher.encrypt(emailF.plain) : ''),
                addr.encrypted ? addr.raw : (addr.plain ? cipher.encrypt(addr.plain) : ''),
                pHash,
                c.id
              );
          } catch (err) {
            logger.error('pii_startup_migration_row_skipped', { table: 'customers', id: c.id, error: err?.message || String(err) });
          }
        }
      });
    } catch (err) {
      logger.error('pii_startup_migration_error', { error: err?.message || String(err) });
    }
  };

  const appUrlPath = (routePath) => {
    const base = (cfg.appUrl || 'http://localhost:3000').replace(/\/+$/, '');
    const cleanPath = String(routePath || '/').startsWith('/') ? String(routePath) : `/${String(routePath)}`;
    if (cfg.frontendRouting === 'path') {
      const mapped = cleanPath === '/pay' ? '/dashboard/billing' : cleanPath;
      return `${base}${mapped}`;
    }
    return `${base}/#${cleanPath}`;
  };

  const handlePlanExpired = async (u, prevPlanArg) => {
    const prevPlan = prevPlanArg || u.prevPlan || 'paid';
    await logAudit(null, 'plan.expired_downgrade', 'user', u.id, {
      from: prevPlan,
      to: 'free',
      expiredAt: u.expiredAt || null,
      storeName: u.store_name || ''
    });
    await notify(
      u.id,
      'warning',
      'انتهى اشتراكك وتم تحويل حسابك للباقة المجانية',
      `انتهت صلاحية باقتك (${prevPlan}) وتم تحويل الحساب تلقائيًا إلى الباقة المجانية. يمكنك التجديد في أي وقت من صفحة الفوترة.`,
      '#/pay'
    );
    if (u.email) {
      const payUrl = appUrlPath('/dashboard/billing');
      Promise.resolve(mailer.send({
        to: u.email,
        subject: 'انتهى اشتراكك في OrderFlow — تم التحويل للباقة المجانية',
        type: 'plan_expired',
        url: payUrl,
        text: `مرحبًا ${u.store_name || ''}، انتهت صلاحية اشتراكك في باقة (${prevPlan}) وتم تحويل حسابك تلقائيًا إلى الباقة المجانية. يمكنك التجديد عبر: ${payUrl}`
      })).catch(() => {});
    }
  };

  const app = {
    cfg,
    ...store,
    storage,
    logger,
    limiter,
    sqliteLimiter,
    cipher,
    session,
    mailer,
    sms,
    notify,
    logAudit,
    logPiiAccess,
    appUrlPath,
    sendSecurityAlert: (opts) => sendSecurityAlert(app, opts),
    trackOwnerLoginIp: (ownerUser, ip) => trackOwnerLoginIp(app, ownerUser, ip),
    getPlatformSettings,
    setPlatformSetting,
    requireOwner,
    requireModerator,
    requirePermission,
    requireAdmin,
    model: createModel(store.q, cipher, { onPlanExpired: handlePlanExpired })
  };
  appRef = app;
  app.payments = createPayments(app);
  app.connectors = createConnectors(app);
  app.couriers = createCouriers(app);

  app.testS3Connection = () => testS3Connection(cfg);
  app.testStorageConnection = () => storage.testConnection();
  app.createBackup = () => {
    if (store.isPg) {
      const now = nowIso();
      setPlatformSetting('last_backup_at', now).catch(() => {});
      setPlatformSetting('last_backup_upload_status', 'managed:supabase').catch(() => {});
      return {
        filename: 'supabase-managed-postgres',
        file: 'supabase-managed-postgres',
        size: 0,
        encrypted: true,
        managed: true,
        provider: 'supabase',
        createdAt: now,
        kept: 7,
        pruned: []
      };
    }
    const res = backupDatabase(store.db, cfg.backupDir, cfg.backupKeepCount, {
      encryptionKey: cfg.backupEncryptionKey || ''
    });
    setPlatformSetting('last_backup_at', res.createdAt).catch(() => {});
    setPlatformSetting('last_backup_file', res.filename).catch(() => {});
    setPlatformSetting('last_backup_encrypted', res.encrypted ? '1' : '0').catch(() => {});
    const s3Configured = Boolean(cfg.backupS3Endpoint && cfg.backupS3Bucket && cfg.backupS3AccessKey && cfg.backupS3Secret);
    if (s3Configured || storage.enabled) {
      setPlatformSetting('last_backup_upload_status', 'uploading').catch(() => {});
      app.lastBackupUpload = { status: 'uploading', uploadedAt: null, key: '' };
      const uploadTask = s3Configured
        ? uploadBackupToS3(res.file, cfg)
        : storage.uploadBackup(res.file);
      res.uploadPromise = uploadTask
        .then(async (u) => {
          const status = u.uploaded ? `uploaded:${u.key}` : 'skipped';
          const uploadedAt = u.uploaded ? nowIso() : '';
          app.lastBackupUpload = { status, uploadedAt: uploadedAt || null, key: u.key || '' };
          try {
            await setPlatformSetting('last_backup_upload_status', status);
            if (u.uploaded) {
              await setPlatformSetting('last_backup_uploaded_at', uploadedAt);
              await setPlatformSetting('last_backup_s3_key', u.key || '');
            }
          } catch (_) {}
          return u;
        })
        .catch(async (err) => {
          const errMsg = String(err?.message || 'error').slice(0, 120);
          const status = `failed:${errMsg}`;
          app.lastBackupUpload = { status, uploadedAt: null, key: '', error: errMsg };
          try {
            await setPlatformSetting('last_backup_upload_status', status);
            app.sendSecurityAlert({
              severity: 'high',
              title: 'فشل رفع النسخة الاحتياطية إلى التخزين الخارجي',
              details: { file: res.filename, error: String(err?.message || '').slice(0, 180) }
            }).catch(() => {});
          } catch (_) {}
          return { uploaded: false, error: errMsg };
        });
    } else {
      setPlatformSetting('last_backup_upload_status', 'local_only').catch(() => {});
      app.lastBackupUpload = { status: 'local_only', uploadedAt: null, key: '' };
    }
    return res;
  };
  app.listBackups = () => (store.isPg ? [] : listBackups(cfg.backupDir));

  app.deleteUserUploadFiles = async (userIds) => {
    const rawList = Array.isArray(userIds) ? userIds : [userIds];
    const ids = [...new Set(rawList.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(',');
    const rows = await store.q(`SELECT DISTINCT filename FROM user_uploads WHERE user_id IN (${placeholders})`).all(...ids);
    if (!rows.length) return 0;
    const uploadsRoot = path.resolve(cfg.uploadsDir);
    const realRoot = (() => { try { return fs.realpathSync(uploadsRoot); } catch { return uploadsRoot; } })();
    const refProdSql = `SELECT 1 FROM products WHERE image = ? AND user_id NOT IN (${placeholders}) LIMIT 1`;
    const refImgSql = `SELECT 1 FROM product_images WHERE url = ? AND user_id NOT IN (${placeholders}) LIMIT 1`;
    let removed = 0;
    for (const row of rows) {
      const filename = String(row.filename || '');
      if (!filename || path.basename(filename) !== filename || filename.includes('\0') || filename.startsWith('.')) continue;
      const publicUrl = `/api/uploads/products/${filename}`;
      if ((await store.q(refProdSql).get(publicUrl, ...ids)) || (await store.q(refImgSql).get(publicUrl, ...ids))) continue;
      if (storage.enabled) {
        try {
          await storage.deleteProductImage(filename, cfg.uploadsDir);
          removed += 1;
        } catch (err) {
          if (!closed) logger.error('delete_user_upload_file_error', { filename, error: err.message || String(err) });
        }
        continue;
      }
      const abs = path.resolve(uploadsRoot, filename);
      if (!abs.startsWith(uploadsRoot + path.sep)) continue;
      try {
        const realParent = fs.realpathSync(path.dirname(abs));
        if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) continue;
        fs.unlinkSync(abs);
        removed += 1;
      } catch (err) {
        if (err && err.code !== 'ENOENT' && !closed) {
          logger.error('delete_user_upload_file_error', { filename, error: err.message || String(err) });
        }
      }
    }
    return removed;
  };

  const getLastBackupMs = async () => {
    const s = await getPlatformSettings();
    const settingMs = s.last_backup_at ? Date.parse(s.last_backup_at) : 0;
    const latestFile = store.isPg ? null : listBackups(cfg.backupDir)[0];
    const fileMs = latestFile?.createdAt ? Date.parse(latestFile.createdAt) : 0;
    return Math.max(Number.isFinite(settingMs) ? settingMs : 0, Number.isFinite(fileMs) ? fileMs : 0);
  };

  const logPurgeError = (step, err) => {
    if (!closed) {
      logger.error('purge_step_error', { step, error: err?.message || String(err) });
    }
  };

  const router = createRouter();
  const serveStatic = createStatic(cfg.publicDir);

  for (const name of ['auth', 'catalog', 'orders', 'finance', 'account', 'integrations', 'billing', 'ai', 'services', 'owner', 'moderator', 'admin']) {
    require(`./routes/${name}`)(router, app);
  }
  router.get('/api/health', async () => {
    let dbOk = false;
    try {
      dbOk = (await store.q('SELECT 1 AS ok').get())?.ok === 1;
    } catch {
      dbOk = false;
    }
    return {
      ok: dbOk,
      db: dbOk,
      dbEngine: store.dialect,
      storage: storage.provider,
      uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      version: pkg.version || '1.0.0'
    };
  }, { auth: false });

  // مهمة الصيانة الدورية (كل ساعة): تنظيف التجريبي، حدود الطلبات، الباقات، إخفاء PII، سجل الوصول، حذف الحسابات، مطابقة كاشير، ومراقبة النسخ الاحتياطي
  const purge = async () => {
    if (closed) return;
    const now = nowIso();
    try {
      const demoCutoff = new Date(Date.now() - cfg.demoTtlSec * 1000).toISOString();
      const expiredDemos = await store.q('SELECT id FROM users WHERE is_demo = 1 AND created_at < ?').all(demoCutoff);
      if (expiredDemos.length) {
        await app.deleteUserUploadFiles(expiredDemos.map((u) => u.id));
        await store.q('DELETE FROM users WHERE is_demo = 1 AND created_at < ?').run(demoCutoff);
      }
    } catch (err) { logPurgeError('expired_demos', err); }
    try {
      await store.q('DELETE FROM auth_tokens WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)').run(now, new Date(Date.now() - 86400_000).toISOString());
    } catch (err) { logPurgeError('auth_tokens', err); }
    try {
      await store.q('DELETE FROM courier_webhook_events WHERE created_at < ?').run(new Date(Date.now() - 30 * 86400_000).toISOString());
    } catch (err) { logPurgeError('courier_webhook_events', err); }

    // TASK 6: تنظيف صفوف rate_limits المنتهية
    try { await sqliteLimiter.purge(); } catch (err) { logPurgeError('rate_limits', err); }

    // 1) تخفيض الباقات المنتهية تلقائيًا إلى free وإشعار التاجر
    try {
      const expired = await store.q("SELECT * FROM users WHERE role = 'client' AND is_demo = 0 AND plan <> 'free' AND plan_expires_at IS NOT NULL AND plan_expires_at <= ?").all(now);
      for (const u of expired) {
        await app.model.enforcePlanExpiry(u);
      }
    } catch (err) { logPurgeError('plan_expiry', err); }

    // 2) تذكير قبل 3 أيام من انتهاء الاشتراك (مرة واحدة لكل دورة)
    try {
      const inThreeDays = new Date(Date.now() + 3 * 86400_000).toISOString();
      const threeDaysAgo = new Date(Date.now() - 3 * 86400_000).toISOString();
      const soon = await store.q(`SELECT * FROM users
        WHERE role = 'client' AND is_demo = 0 AND plan <> 'free'
          AND plan_expires_at IS NOT NULL AND plan_expires_at > ? AND plan_expires_at <= ?
          AND (plan_reminded_at IS NULL OR plan_reminded_at < ?)`).all(now, inThreeDays, threeDaysAgo);
      for (const u of soon) {
        const daysLeft = Math.max(1, Math.ceil((Date.parse(u.plan_expires_at) - Date.now()) / 86400_000));
        await store.q('UPDATE users SET plan_reminded_at = ? WHERE id = ?').run(now, u.id);
        await notify(
          u.id,
          'warning',
          `تذكير: اشتراكك ينتهي خلال ${daysLeft} ${daysLeft === 1 ? 'يوم' : 'أيام'}`,
          'جدّد اشتراكك من صفحة الفوترة لتفادي التحويل التلقائي إلى الباقة المجانية.',
          '#/pay'
        );
        if (u.email) {
          const payUrl = appUrlPath('/dashboard/billing');
          Promise.resolve(mailer.send({
            to: u.email,
            subject: `تذكير تجديد اشتراك OrderFlow — متبقي ${daysLeft} أيام`,
            type: 'plan_expiring_soon',
            url: payUrl,
            text: `مرحبًا ${u.store_name || ''}، يتبقى ${daysLeft} أيام على انتهاء باقتك الحالية (${u.plan}). جدّد اشتراكك من: ${payUrl}`
          })).catch(() => {});
        }
      }
    } catch (err) { logPurgeError('plan_reminders', err); }

    // 3) TASK 8: إخفاء بيانات المشترين (PII) للطلبات المكتملة/المرتجعة/الملغاة والعملاء بلا طلبات الأقدم من PII_RETENTION_DAYS
    try {
      const pSettings = await getPlatformSettings();
      const retentionDays = Math.max(1, Number(pSettings.pii_retention_days || cfg.piiRetentionDays || 30) || 30);
      const cutoff = new Date(Date.now() - retentionDays * 86400_000).toISOString();
      const anonLabel = cipher.encrypt('عميل محذوف البيانات');
      const ordersRes = await store.q(`
        UPDATE orders
        SET customer = ?, phone = '', phone_hash = '', address = '', awb_number = '', tracking_url = '', pii_purged_at = ?
        WHERE status IN (2, 3, 4)
          AND pii_purged_at IS NULL
          AND COALESCE(delivered_at, cancelled_at, created_at) <= ?
      `).run(anonLabel, now, cutoff);

      const customersRes = await store.q(`
        UPDATE customers
        SET name = ?, phone = '', phone_hash = '', address = '', email = '', notes = '', pii_purged_at = ?
        WHERE pii_purged_at IS NULL
          AND (
            (EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = customers.id)
              AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = customers.id AND o.pii_purged_at IS NULL))
            OR (NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = customers.id)
              AND created_at <= ?)
          )
      `).run(anonLabel, now, cutoff);

      const ordersPurged = Number(ordersRes.changes || 0);
      const customersPurged = Number(customersRes.changes || 0);
      if (ordersPurged > 0 || customersPurged > 0) {
        await logAudit(null, 'privacy.pii_purged', 'platform', null, {
          ordersPurged,
          customersPurged,
          retentionDays
        });
      }
    } catch (err) { logPurgeError('pii_purge', err); }

    // 4) TASK 9: حذف سجلات pii_access_log الأقدم من سنة واحدة
    try {
      const oneYearAgo = new Date(Date.now() - 365 * 86400_000).toISOString();
      await store.q('DELETE FROM pii_access_log WHERE created_at < ?').run(oneYearAgo);
    } catch (err) { logPurgeError('pii_access_log', err); }

    // 5) TASK 17: تنفيذ حذف الحسابات التي مر على طلب حذفها 14 يومًا مع الاحتفاظ بسجل مدفوعات مجهول الهوية لأغراض ضريبية
    try {
      const delCutoff = new Date(Date.now() - 14 * 86400_000).toISOString();
      const doomed = await store.q("SELECT id FROM users WHERE role = 'client' AND deletion_requested_at IS NOT NULL AND deletion_requested_at <= ?").all(delCutoff);
      for (const u of doomed) {
        await store.tx(async () => {
          const pays = await store.q('SELECT * FROM plan_payments WHERE user_id = ?').all(u.id);
          for (const p of pays) {
            await store.q(`INSERT INTO anonymized_payments (receipt_no, tx_ref, plan, cycle, amount, discount, currency, method, status, paid_at, created_at, anonymized_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(
                p.receipt_no || null,
                p.tx_ref,
                p.plan,
                p.cycle,
                p.amount,
                p.discount || 0,
                p.currency || 'EGP',
                p.method,
                p.status,
                p.updated_at || p.created_at || null,
                p.created_at,
                now
              );
          }
          await app.deleteUserUploadFiles([u.id]);
          await store.q('DELETE FROM users WHERE id = ?').run(u.id);
          await logAudit(null, 'account.scheduled_delete_executed', 'user', u.id, { anonymizedPayments: pays.length });
        });
      }
    } catch (err) { logPurgeError('scheduled_deletions', err); }

    // 6) TASK 16: مطابقة مدفوعات كاشير المعلّقة لأكثر من 30 دقيقة
    try {
      if (typeof app.payments.reconcilePendingPayments === 'function') {
        Promise.resolve(app.payments.reconcilePendingPayments()).catch((err) => logPurgeError('reconcile_payments', err));
      }
    } catch (err) { logPurgeError('reconcile_payments', err); }

    // 7) TASK 18C: تنبيه أمني إذا مرت 36 ساعة دون نسخة احتياطية ناجحة (لقواعد SQLite على القرص فقط؛ Supabase يدير النسخ تلقائيًا)
    try {
      if (!store.isPg && cfg.dbFile && cfg.dbFile !== ':memory:') {
        const s = await getPlatformSettings();
        const lastAt = await getLastBackupMs();
        const firstStartedMs = s.first_started_at ? Date.parse(s.first_started_at) : 0;
        const baselineMs = Number.isFinite(firstStartedMs) && firstStartedMs > 0 ? firstStartedMs : startedAtMs;
        const staleMs = 36 * 3600_000;
        const overdue = lastAt ? (Date.now() - lastAt > staleMs) : (Date.now() - baselineMs > staleMs);
        if (overdue) {
          const recentAlert = await store.q(
            "SELECT id FROM security_events WHERE title LIKE '%النسخ الاحتياطي%' AND created_at > ?"
          ).get(new Date(Date.now() - 12 * 3600_000).toISOString());
          if (!recentAlert) {
            app.sendSecurityAlert({
              severity: 'high',
              title: 'تأخر النسخ الاحتياطي لقاعدة البيانات لأكثر من 36 ساعة',
              details: { lastBackupAt: lastAt ? new Date(lastAt).toISOString() : 'never' }
            }).catch(() => {});
          }
        }
      }
    } catch (err) { logPurgeError('backup_staleness_check', err); }
  };
  app.runPurge = purge;

  const ready = runStartupMigrations().then(() => purge());
  ready.catch((err) => {
    if (!closed) logger.error('app_startup_error', { error: err?.message || String(err) });
  });
  app.ready = ready;

  const purgeTimer = setInterval(() => {
    ready.then(() => purge()).catch(() => {});
  }, 3600_000);
  purgeTimer.unref();

  // مزامنة خلفية مجدولة للربط النشط مع الأسواق (تمنع التداخل المتزامن)
  let autoSyncTimer = null;
  if (cfg.autoSyncIntervalMin > 0) {
    autoSyncTimer = setInterval(() => {
      ready.then(() => app.connectors.syncAllActiveConnections()).catch((e) => logger.error('auto_sync_error', { error: e?.message || String(e) }));
    }, cfg.autoSyncIntervalMin * 60_000);
    autoSyncTimer.unref();
  }

  // نسخ احتياطي يومي تلقائي لقاعدة بيانات SQLite عبر VACUUM INTO مع فحص التأخر بعد الإقلاع والاحتفاظ بآخر 7 نسخ
  let startupBackupTimer = null;
  let backupTimer = null;
  if (!store.isPg && cfg.dbFile && cfg.dbFile !== ':memory:' && cfg.backupDir) {
    const canAutoBackup = !cfg.enforcedProd || (cfg.backupEncryptionKey && cfg.backupEncryptionKey.length >= 16);
    if (canAutoBackup) {
      startupBackupTimer = setTimeout(async () => {
        if (closed) return;
        try {
          await ready;
          if (closed) return;
          const lastAt = await getLastBackupMs();
          if (!lastAt || (Date.now() - lastAt > 24 * 3600_000)) {
            app.createBackup();
          }
        } catch (e) {
          if (!closed) logger.error('startup_backup_error', { error: e?.message || String(e) });
        }
      }, 5000);
      startupBackupTimer.unref();
    }
    backupTimer = setInterval(() => {
      if (closed) return;
      try { app.createBackup(); } catch (e) { if (!closed) logger.error('backup_error', { error: e?.message || String(e) }); }
    }, 24 * 3600_000);
    backupTimer.unref();
  }

  // معالجة طابور دفع المخزون الثنائي (sync_outbox) وتتبّع شحنات شركات الشحن دوريًا
  let outboxTimer = null;
  if (cfg.autoSyncIntervalMin > 0 && typeof app.connectors.processSyncOutbox === 'function') {
    outboxTimer = setInterval(() => {
      ready.then(() => app.connectors.processSyncOutbox(20)).catch((e) => logger.error('outbox_error', { error: e?.message || String(e) }));
    }, 60_000);
    outboxTimer.unref();
  }

  // معالجة طابور مزامنة المخزون اللحظي لمنع البيع الزائد كل 30 ثانية
  let inventorySyncTimer = null;
  if ((store.isPg || (cfg.dbFile && cfg.dbFile !== ':memory:')) && typeof app.connectors.processInventorySyncQueue === 'function') {
    inventorySyncTimer = setInterval(() => {
      ready.then(() => app.connectors.processInventorySyncQueue({ limit: 25 })).catch((e) => logger.error('inventory_sync_error', { error: e?.message || String(e) }));
    }, 30_000);
    inventorySyncTimer.unref();
  }

  let courierPollTimer = null;
  if (cfg.courierPollIntervalMin > 0 && typeof app.couriers.pollOpenShipments === 'function') {
    courierPollTimer = setInterval(() => {
      ready.then(() => app.couriers.pollOpenShipments(50)).catch((e) => logger.error('courier_poll_error', { error: e?.message || String(e) }));
    }, cfg.courierPollIntervalMin * 60_000);
    courierPollTimer.unref();
  }

  const AI_STUDIO_HOST_RE = /^ais-(dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.run\.app$/i;
  const corsAllowedOriginsSet = new Set(
    cfg.allowedOrigins
      .map((u) => { try { return new URL(u).origin; } catch { return ''; } })
      .filter(Boolean)
  );
  const trustedOriginsSet = new Set(corsAllowedOriginsSet);
  const addPairedAiStudioOrigin = (urlObj) => {
    if (cfg.isAiStudioHost && AI_STUDIO_HOST_RE.test(urlObj.host)) {
      const pairedHost = /^ais-dev-/i.test(urlObj.host)
        ? urlObj.host.replace(/^ais-dev-/i, 'ais-pre-')
        : urlObj.host.replace(/^ais-pre-/i, 'ais-dev-');
      trustedOriginsSet.add(`${urlObj.protocol}//${pairedHost}`);
    }
  };
  for (const raw of [cfg.appUrl, ...cfg.allowedOrigins]) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      trustedOriginsSet.add(parsed.origin);
      addPairedAiStudioOrigin(parsed);
    } catch { /* ignore invalid origin */ }
  }
  const sameOrigin = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    const hops = Math.max(1, Number(cfg.trustProxyHops) || 1);
    let fHost = '';
    if (cfg.trustProxy && req.headers['x-forwarded-host']) {
      const parts = String(req.headers['x-forwarded-host']).split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) fHost = parts[Math.max(0, parts.length - hops)];
    }
    const host = fHost || req.headers.host || '';
    let fProto = '';
    if (cfg.trustProxy && req.headers['x-forwarded-proto']) {
      const pParts = String(req.headers['x-forwarded-proto']).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (pParts.length) fProto = pParts[Math.max(0, pParts.length - hops)];
    }
    const appIsHttps = Boolean(cfg.appUrl && cfg.appUrl.toLowerCase().startsWith('https://'));
    const expectedProto = (fProto === 'https' || appIsHttps || cfg.enforcedProd || Boolean(req.socket?.encrypted))
      ? 'https:'
      : 'http:';
    try {
      const u = new URL(origin);
      if (trustedOriginsSet.has(u.origin)) {
        return !cfg.enforcedProd || u.protocol === 'https:' || u.protocol === expectedProto;
      }
      if (host && u.host.toLowerCase() === String(host).toLowerCase()) {
        if (u.protocol === expectedProto) return true;
        return !cfg.enforcedProd && (u.protocol === 'http:' || u.protocol === 'https:');
      }
      if (!cfg.enforcedProd && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
      return false;
    } catch { return false; }
  };

  const applyCors = (req, res) => {
    const origin = req.headers.origin;
    if (!origin) return false;
    let normalized = '';
    try { normalized = new URL(origin).origin; } catch { return false; }
    if (!corsAllowedOriginsSet.has(normalized)) return false;
    res.setHeader('Access-Control-Allow-Origin', normalized);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Impersonate-Token, X-Omni-Token, Idempotency-Key');
    res.setHeader('Access-Control-Max-Age', '600');
    return true;
  };

  async function handleApi(req, res, url, reqId) {
    const corsMatched = applyCors(req, res);
    if (req.method === 'OPTIONS') {
      if (req.headers.origin && !corsMatched && !sameOrigin(req)) {
        throw new HttpError(403, 'النطاق غير مصرّح به (CORS)');
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const ip = clientIp(req, cfg.trustProxy, cfg.trustProxyHops);
    if (!(await limiter.hit(`api:${ip}`, 600, 60_000))) throw new HttpError(429, 'طلبات كثيرة، انتظر قليلًا ثم حاول مجددًا');

    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const { route, params, pathMatched } = router.match(method, url.pathname);
    if (!route) throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'الطريقة غير مسموحة' : 'المسار غير موجود');

    if (method !== 'GET' && !route.webhook) {
      if (req.headers['x-requested-with'] !== 'omniarab' || !sameOrigin(req)) throw new HttpError(403, 'طلب غير مسموح');
    }

    const sess = await session.inspect(req);
    const user = sess.user;

    const isOwnerRoute = route.owner || route.admin || url.pathname.startsWith('/api/owner') || url.pathname.startsWith('/api/admin');
    const isModRoute = route.moderator || url.pathname.startsWith('/api/moderator');

    // كشف الإبطال الفوري للجلسة (عند حذف أو إيقاف المشرف أو تغيير كلمة مروره أو انتهاء رمز المعاينة)
    if (sess.revoked && route.auth) {
      if (!sess.isImpersonation || sess.reason === 'impersonator_revoked') {
        session.clear(res);
      }
      throw new HttpError(401, 'تم إنهاء جلستك بواسطة الإدارة، يرجى تسجيل الدخول مجددًا', { code: 'SESSION_REVOKED', reason: sess.reason });
    }

    // TASK 4: تقييد الجلسة إذا كانت مخصصة لإعداد المصادقة الثنائية الإلزامية (setup2fa: 1)
    if (user && user._setup2fa && !isAllowedDuring2faSetup(method, url.pathname)) {
      throw new HttpError(403, 'يجب تفعيل المصادقة الثنائية (2FA) أولاً قبل استخدام لوحة التحكم.', { code: '2FA_SETUP_REQUIRED' });
    }

    // حماية مسارات المالك والمشرفين: إرجاع 404 Not Found لغير المصرح لهم لإخفاء وجود اللوحات تمامًا
    if (isOwnerRoute) {
      requireOwner(user);
    } else if (isModRoute) {
      requireModerator(user);
      if (route.permission) requirePermission(user, route.permission);
    } else if (route.auth && !user) {
      throw new HttpError(401, 'سجّل الدخول للمتابعة', { code: 'AUTH' });
    }

    if (user && user._readOnly && method !== 'GET' && url.pathname !== '/api/auth/logout') {
      throw new HttpError(403, 'وضع المعاينة للقراءة فقط: لا يمكن إجراء تعديلات نيابة عن العميل', { code: 'READ_ONLY_IMPERSONATION' });
    }

    let body = {};
    let raw = Buffer.alloc(0);
    if (method !== 'GET') {
      raw = await readBody(req, route.maxBody || 1_000_000);
      if (raw.length) {
        if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'نوع المحتوى غير مدعوم');
        try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'صيغة JSON غير صالحة'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'صيغة الطلب غير صالحة');
        body = sanitizePayload(body);
      }
    }

    const out = await route.handler({ req, res, url, query: Object.fromEntries(url.searchParams), params, body, rawBody: raw, user, ip, sess, reqId });
    if (!res.writableEnded && !res.headersSent) sendJson(res, 200, out ?? { ok: true }, req);
  }

  const server = http.createServer(async (req, res) => {
    const reqStart = Date.now();
    const reqId = logger.requestId();
    res.setHeader('X-Request-Id', reqId);
    securityHeaders(res, cfg);
    let parsedPath = req.url || '/';
    try {
      await ready;
      let url;
      try { url = new URL(req.url, 'http://localhost'); parsedPath = url.pathname; } catch { throw new HttpError(400, 'عنوان غير صالح'); }
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url, reqId);
        logger.debug('api_request', {
          reqId,
          method: req.method,
          path: url.pathname,
          status: res.statusCode,
          ms: Date.now() - reqStart
        });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'الطريقة غير مسموحة');

      // حماية الوصول المباشر من شريط العنوان لمسارات المالك والمشرفين (/owner, /moderator, /admin)
      let normalizedPanelPath = url.pathname;
      try { normalizedPanelPath = decodeURIComponent(url.pathname).toLowerCase(); } catch { normalizedPanelPath = url.pathname.toLowerCase(); }
      const neededRole = requiredRoleForPath(normalizedPanelPath);
      if (neededRole) {
        const user = await session.read(req);
        if (!canAccessPanel(user, neededRole)) {
          return sendText(res, 404, req.method === 'HEAD' ? '' : renderServer404Html(url.pathname), {
            'Content-Type': 'text/html; charset=utf-8'
          });
        }
      }

      // السماح دومًا بتقديم /js/print.js المستخدم في الفواتير والبوالص المطبوعة حتى مع SERVE_LEGACY_SPA=0
      if (!cfg.serveLegacySpa && url.pathname !== '/js/print.js') {
        return sendJson(res, 404, { error: 'المسار غير موجود (واجهة Next.js تُقدَّم بشكل مستقل)' });
      }
      serveStatic(req, res, url.pathname);
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message, ...e.extra });
      logger.reportError(e, { reqId, method: req.method, path: parsedPath, source: 'http_500' });
      sendJson(res, 500, { error: 'حدث خطأ في الخادم، حاول مجددًا.', requestId: reqId });
    }
  });

  // حماية الخادم من هجمات Slowloris والاتصالات المعلّقة مع إتاحة مهلة كافية لطلبات Gemini (60s)
  server.requestTimeout = 90_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;
  server.maxHeadersCount = 64;

  const close = async () => {
    if (closed) return;
    closed = true;
    app.connectors.stop?.();
    clearInterval(purgeTimer);
    if (autoSyncTimer) clearInterval(autoSyncTimer);
    if (startupBackupTimer) clearTimeout(startupBackupTimer);
    if (backupTimer) clearInterval(backupTimer);
    if (outboxTimer) clearInterval(outboxTimer);
    if (inventorySyncTimer) clearInterval(inventorySyncTimer);
    if (courierPollTimer) clearInterval(courierPollTimer);
    limiter.stop();
    if (server.listening) {
      await new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 5000);
        forceTimer.unref();
        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        server.closeIdleConnections?.();
      });
    }
    try { await ready; } catch (_) {}
    await store.close();
  };

  return {
    server,
    cfg,
    ready,
    close,
    app,
    mailer,
    sms,
    logger,
    db: store.db,
    pool: store.pool,
    isPg: store.isPg,
    storage,
    runPurge: app.runPurge,
    sendSecurityAlert: app.sendSecurityAlert,
    createBackup: app.createBackup
  };
}

module.exports = { createApp };
