'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { deriveSubkey } = require('./security');
const { password: validatePassword } = require('./util');

const ROOT = path.join(__dirname, '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* ملف .env اختياري */ }

const flag = (v, dflt) => (v === undefined || v === '' ? dflt : ['1', 'true', 'yes'].includes(String(v).toLowerCase()));

const AI_STUDIO_URL_RE = /^https:\/\/ais-(dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.run\.app$/i;
const AI_STUDIO_SVC_RE = /^ais-(dev|pre)-[a-z0-9-]+$/i;
const PLACEHOLDER_DOMAIN_RE = /(^|[/.@])yourdomain\.com($|[/:,;\s])/i;

function detectAiStudioHost(rawAppUrl, rawKService, { urlExplicit = false, kServiceExplicit = false, appletId = '' } = {}) {
  const url = String(rawAppUrl || '').trim().replace(/\/+$/, '');
  const svc = String(rawKService || '').trim();
  const aid = String(appletId || '').trim();
  if (AI_STUDIO_URL_RE.test(url)) return true;
  if (urlExplicit) return false;
  if (!url && AI_STUDIO_SVC_RE.test(svc)) return true;
  if (!url && !kServiceExplicit && aid) return true;
  return false;
}

function hasPlaceholderTemplateEnv(env) {
  if (!env || typeof env !== 'object') return false;
  return [env.DOMAIN, env.ALLOWED_ORIGINS, env.NEXT_PUBLIC_APP_URL, env.OWNER_EMAIL]
    .some((v) => PLACEHOLDER_DOMAIN_RE.test(String(v || '')));
}

function isWritableDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    fs.accessSync(dirPath, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isWritableDbFile(dbFilePath) {
  if (!dbFilePath || dbFilePath === ':memory:') return true;
  const abs = path.resolve(dbFilePath);
  if (!isWritableDir(path.dirname(abs))) return false;
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const target = abs + suffix;
      if (fs.existsSync(target)) {
        fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isLocalUrl(rawUrl) {
  if (!rawUrl) return true;
  try {
    const u = new URL(String(rawUrl));
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

function loadOrCreateSecretsFile(dataDir, filename = '.dev-secrets.json') {
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch {
    // في حالة نظام ملفات للقراءة فقط نتابع بالقيم المولّدة في الذاكرة
  }
  const filePath = path.join(dataDir, filename);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (
        parsed &&
        typeof parsed.sessionSecret === 'string' && parsed.sessionSecret.length >= 32 &&
        typeof parsed.dataEncryptionKey === 'string' && parsed.dataEncryptionKey.length >= 32 &&
        parsed.sessionSecret !== parsed.dataEncryptionKey
      ) {
        return parsed;
      }
    }
  } catch {
    // إعادة توليد الملف إذا كان تالفًا
  }
  const generated = {
    sessionSecret: crypto.randomBytes(48).toString('hex'),
    dataEncryptionKey: crypto.randomBytes(48).toString('hex')
  };
  try {
    fs.writeFileSync(filePath, JSON.stringify(generated, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
  } catch {
    // في حالة عدم إمكانية الكتابة (مثل نظام ملفات للقراءة فقط) نتابع بالقيم المولّدة
  }
  return generated;
}

function loadOrCreateDevSecrets(dataDir) {
  return loadOrCreateSecretsFile(dataDir, '.dev-secrets.json');
}

/**
 * يجهّز إعدادات التشغيل الآمنة عند إقلاع server.js داخل الحاويات (مثل AI Studio و Cloud Run):
 * - يضمن وجود مجلد بيانات قابل للكتابة (مع بديل تلقائي خاص بالمستخدم في os.tmpdir() بصلاحيات 0700 إذا كان المسار الافتراضي للقراءة فقط).
 * - يولّد مفاتيح تشغيل عشوائية مؤقتة (384-bit) تلقائيًا داخل بيئة AI Studio و Cloud Run عند غياب SESSION_SECRET أو DATA_ENCRYPTION_KEY
 *   حتى لا يفشل فحص جاهزية الحاوية (HEALTH_CHECK_CONTAINER_ERROR)، مع إمكانية فرض الإغلاق الآمن (Fail-Closed) عبر
 *   ALLOW_EPHEMERAL_SECRETS=0 أو REQUIRE_EXPLICIT_SECRETS=1، والإغلاق الآمن افتراضيًا في خوادم الإنتاج المستقلة خارج Cloud Run.
 */
function resolveServerRuntimeOverrides(env = process.env) {
  const overrides = {};
  const ensureFallbackDir = () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
    const fallbackDir = path.join(os.tmpdir(), `orderflow-data-${uid}`);
    fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(fallbackDir, 0o700); } catch { /* ignore */ }
    return fallbackDir;
  };

  const requestedDir = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
  let effectiveDir = requestedDir;

  if (!isWritableDir(requestedDir)) {
    effectiveDir = ensureFallbackDir();
    overrides.dataDir = effectiveDir;
    console.warn(`[config] تحذير: مجلد البيانات (${requestedDir}) غير قابل للكتابة — تم التحويل تلقائيًا إلى ${effectiveDir}`);
  }

  const requestedDb = String(env.DB_FILE || env.DB_PATH || '').trim();
  if (requestedDb && requestedDb !== ':memory:') {
    const resolvedDb = path.resolve(requestedDb);
    if (!isWritableDbFile(resolvedDb)) {
      let candidateDb = path.join(effectiveDir, path.basename(resolvedDb) || 'omniarab.db');
      if (path.resolve(candidateDb) === resolvedDb || !isWritableDbFile(candidateDb)) {
        effectiveDir = ensureFallbackDir();
        overrides.dataDir = effectiveDir;
        candidateDb = path.join(effectiveDir, path.basename(resolvedDb) || 'omniarab.db');
      }
      overrides.dbFile = candidateDb;
      console.warn(`[config] تحذير: ملف قاعدة البيانات (${resolvedDb}) غير قابل للكتابة — تم التحويل تلقائيًا إلى ${candidateDb}`);
    }
  } else if (!requestedDb && overrides.dataDir) {
    overrides.dbFile = path.join(effectiveDir, 'omniarab.db');
  }

  const rawAppUrl = String(env.APP_URL || '').trim().replace(/\/+$/, '');
  const rawKService = String(env.K_SERVICE || '').trim();
  const isAiStudioHost = detectAiStudioHost(rawAppUrl, rawKService, { appletId: env.APPLET_ID });
  const isCloudRun = Boolean(rawKService || String(env.K_REVISION || '').trim() || String(env.K_CONFIGURATION || '').trim());
  const isCloudRunTemplateFallback = isCloudRun && !isAiStudioHost && !rawAppUrl && hasPlaceholderTemplateEnv(env);
  const requireExplicit = flag(env.REQUIRE_EXPLICIT_SECRETS, false);
  const defaultAllowEphemeral = Boolean(isAiStudioHost || isCloudRun);
  const allowEphemeral = (isAiStudioHost || isCloudRunTemplateFallback)
    ? true
    : (flag(env.ALLOW_EPHEMERAL_SECRETS, defaultAllowEphemeral) && !requireExplicit);
  const hasValidSession = Boolean(env.SESSION_SECRET && String(env.SESSION_SECRET).length >= 32);
  const hasValidEnc = Boolean(env.DATA_ENCRYPTION_KEY && String(env.DATA_ENCRYPTION_KEY).length >= 32);

  if (allowEphemeral && (!hasValidSession || !hasValidEnc)) {
    const nodeEnv = env.NODE_ENV || 'development';
    const deployed = Boolean(
      nodeEnv === 'production' ||
      (rawAppUrl && !isLocalUrl(rawAppUrl) && !isAiStudioHost) ||
      (isCloudRun && !isAiStudioHost)
    );
    if (deployed && !flag(env.ALLOW_INSECURE_DEV, false)) {
      const secrets = loadOrCreateSecretsFile(effectiveDir, '.runtime-secrets.json');
      if (!hasValidSession) {
        const explicitEnc = hasValidEnc ? String(env.DATA_ENCRYPTION_KEY) : '';
        overrides.secret = secrets.sessionSecret !== explicitEnc
          ? secrets.sessionSecret
          : crypto.randomBytes(48).toString('hex');
      }
      if (!hasValidEnc) {
        const effectiveSession = String(overrides.secret || env.SESSION_SECRET || '');
        overrides.dataEncryptionKey = secrets.dataEncryptionKey !== effectiveSession
          ? secrets.dataEncryptionKey
          : crypto.randomBytes(48).toString('hex');
      }
      console.warn('[security] تحذير: تم توليد مفاتيح تشغيل عشوائية مؤقتة لتشغيل الحاوية. اضبط SESSION_SECRET و DATA_ENCRYPTION_KEY صراحةً في الإنتاج الدائم (أو عيّن REQUIRE_EXPLICIT_SECRETS=1 لمنع التشغيل دون مفاتيح).');
    }
  }

  return overrides;
}

/** يبني الإعدادات من متغيرات البيئة، ويمكن تجاوزها (للاختبارات) عبر o */
function load(o = {}) {
  const e = process.env;
  const nodeEnv = o.nodeEnv || (o.production === true ? 'production' : (e.NODE_ENV || 'development'));
  const production = o.production !== undefined ? Boolean(o.production) : nodeEnv === 'production';

  const rawAppUrl = String(o.appUrl !== undefined ? o.appUrl : (e.APP_URL || '')).trim().replace(/\/+$/, '');
  const rawKService = String(o.kService !== undefined ? o.kService : (e.K_SERVICE || '')).trim();
  const rawAppletId = String(o.appletId !== undefined ? o.appletId : (e.APPLET_ID || '')).trim();
  const isAiStudioHost = detectAiStudioHost(rawAppUrl, rawKService, {
    urlExplicit: o.appUrl !== undefined,
    kServiceExplicit: o.kService !== undefined,
    appletId: rawAppletId
  });
  const isCloudRunTemplateFallback = Boolean(rawKService) && !isAiStudioHost && !rawAppUrl && o.appUrl === undefined && hasPlaceholderTemplateEnv(e);
  const isAiStudioPreview = isAiStudioHost && !production;
  const allowInsecureDev = flag(o.allowInsecureDev ?? e.ALLOW_INSECURE_DEV, false);
  const allowDevDefaultOwner = flag(o.allowDevDefaultOwner ?? e.ALLOW_DEV_DEFAULT_OWNER, isAiStudioPreview);

  const nonLocalAppUrl = Boolean(rawAppUrl) && !isLocalUrl(rawAppUrl) && !isAiStudioPreview;
  const hasDeployedKService = Boolean(rawKService) && !isAiStudioPreview;
  const deployed = Boolean((production && !isAiStudioPreview) || nonLocalAppUrl || hasDeployedKService);
  const enforcedProd = deployed && !allowInsecureDev;

  const allowIframe = o.allowIframe !== undefined
    ? Boolean(o.allowIframe)
    : (isAiStudioHost ? true : flag(e.ALLOW_IFRAME, false));
  const databaseUrl = String(o.databaseUrl !== undefined ? o.databaseUrl : (e.DATABASE_URL || '')).trim();
  const hasExplicitDataDir = Boolean(o.dataDir || e.DATA_DIR);
  const dataDir = path.resolve(o.dataDir || e.DATA_DIR || path.join(ROOT, 'data'));
  const dbFile = o.dbFile || e.DB_FILE || e.DB_PATH || path.join(dataDir, 'omniarab.db');
  if (enforcedProd && !databaseUrl && !hasExplicitDataDir && !o.dbFile && !e.DB_FILE && !e.DB_PATH) {
    console.warn(`[config] تحذير: لم يُحدد DATA_DIR في بيئة الإنتاج — سيتم تخزين قاعدة البيانات في المجلد الافتراضي: ${dataDir}`);
  }
  if (!databaseUrl && dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true, mode: 0o700 });

  const isHttps = Boolean((rawAppUrl && rawAppUrl.startsWith('https')) || enforcedProd);

  const rawSessionSecret = o.secret !== undefined ? o.secret : e.SESSION_SECRET;
  const rawDataEncKey = o.dataEncryptionKey !== undefined ? o.dataEncryptionKey : e.DATA_ENCRYPTION_KEY;

  if (enforcedProd) {
    if (!rawSessionSecret || String(rawSessionSecret).length < 32) {
      throw new Error('[security] لا يمكن تشغيل الخادم في بيئة الإنتاج/النشر: متغير SESSION_SECRET غير مضبوط أو أقل من 32 حرفًا.');
    }
    if (!rawDataEncKey || String(rawDataEncKey).length < 32) {
      throw new Error('[security] لا يمكن تشغيل الخادم في بيئة الإنتاج/النشر: متغير DATA_ENCRYPTION_KEY غير مضبوط أو أقل من 32 حرفًا.');
    }
    if (String(rawSessionSecret) === String(rawDataEncKey)) {
      throw new Error('[security] لا يمكن تشغيل الخادم في بيئة الإنتاج/النشر: يجب أن يكون DATA_ENCRYPTION_KEY مختلفًا عن SESSION_SECRET.');
    }
  }

  let devSecrets = null;
  const needsDevSession = !rawSessionSecret || String(rawSessionSecret).length < 32;
  const needsDevEnc = !rawDataEncKey || String(rawDataEncKey).length < 32;
  if (!enforcedProd && (needsDevSession || needsDevEnc)) {
    devSecrets = loadOrCreateDevSecrets(dataDir);
  }

  const secret = !needsDevSession ? String(rawSessionSecret) : devSecrets.sessionSecret;
  const rawEncSecret = !needsDevEnc ? String(rawDataEncKey) : (devSecrets ? devSecrets.dataEncryptionKey : secret);
  const sessionKey = deriveSubkey(secret, 'session-hmac-v1', 32);
  const receiptKey = deriveSubkey(secret, 'receipt-hmac-v1', 32);
  const encryptionKey = deriveSubkey(rawEncSecret, 'db-field-aes256gcm-v1', 32);

  // بيانات حساب المالك الوحيد للنظام: الافتراضية فقط في التطوير المحلي مع ALLOW_DEV_DEFAULT_OWNER=1
  const useDefaultDevOwner = !deployed && allowDevDefaultOwner;
  const explicitOwnerPass = o.ownerPassword ?? o.adminPassword ?? e.OWNER_PASSWORD ?? e.ADMIN_PASSWORD;
  const ownerPassword = explicitOwnerPass !== undefined && String(explicitOwnerPass) !== ''
    ? String(explicitOwnerPass)
    : (useDefaultDevOwner ? 'Owner@2026!' : '');

  if (explicitOwnerPass !== undefined && String(explicitOwnerPass) !== '') {
    if (ownerPassword.length < 12 || !validatePassword(ownerPassword)) {
      throw new Error('[security] يجب أن تكون كلمة مرور المالك (OWNER_PASSWORD) 12 حرفًا على الأقل وغير ضعيفة أو شائعة.');
    }
  }

  const explicitOwnerEmailRaw = String(o.ownerEmail ?? e.OWNER_EMAIL ?? e.ADMIN_EMAIL ?? '').trim();
  const explicitOwnerPhoneRaw = String(o.ownerPhone ?? o.adminPhone ?? e.OWNER_PHONE ?? e.ADMIN_PHONE ?? '').trim();
  const hasExplicitOwnerEmail = Boolean(explicitOwnerEmailRaw);
  const hasExplicitOwnerPhone = Boolean(explicitOwnerPhoneRaw);
  const ownerEmail = (explicitOwnerEmailRaw || (useDefaultDevOwner ? 'owner@orderflow.eg' : '')).toLowerCase();
  const ownerPhone = explicitOwnerPhoneRaw || (useDefaultDevOwner ? '01099990000' : '');

  // حساب مشرف افتراضي لبيئة المعاينة فقط (أو عبر MODERATOR_* صراحةً) — لا يُنشأ في الإنتاج أو اختبارات :memory:
  const useDefaultDevModerator = useDefaultDevOwner && dbFile !== ':memory:' && explicitOwnerPass === undefined;
  const explicitModPass = o.moderatorPassword ?? e.MODERATOR_PASSWORD;
  const moderatorPassword = explicitModPass !== undefined && String(explicitModPass) !== ''
    ? String(explicitModPass)
    : (useDefaultDevModerator ? 'Moderator@2026!' : '');
  if (explicitModPass !== undefined && String(explicitModPass) !== '') {
    if (moderatorPassword.length < 12 || !validatePassword(moderatorPassword)) {
      throw new Error('[security] يجب أن تكون كلمة مرور المشرف (MODERATOR_PASSWORD) 12 حرفًا على الأقل وغير ضعيفة أو شائعة.');
    }
  }
  const moderatorEmail = String(
    o.moderatorEmail ?? e.MODERATOR_EMAIL ?? (useDefaultDevModerator ? 'moderator@orderflow.eg' : '')
  ).trim().toLowerCase();
  const moderatorPhone = String(
    o.moderatorPhone ?? e.MODERATOR_PHONE ?? (useDefaultDevModerator ? '01088880000' : '')
  ).trim();
  const moderatorName = String(o.moderatorName ?? e.MODERATOR_NAME ?? 'مشرف منصة OrderFlow').trim();

  const backupDir = path.resolve(o.backupDir || path.join(dataDir, 'backups'));
  const uploadsDir = path.resolve(o.uploadsDir || path.join(dataDir, 'uploads', 'products'));
  const autoSyncRaw = o.autoSyncIntervalMin !== undefined ? o.autoSyncIntervalMin : e.AUTO_SYNC_INTERVAL_MIN;
  const autoSyncIntervalMin = autoSyncRaw === undefined || autoSyncRaw === ''
    ? (dbFile === ':memory:' ? 0 : 15)
    : Math.max(0, Number(autoSyncRaw) || 0);

  // لا نثق بترويسة X-Forwarded-For افتراضيًا إلا عند تفعيل TRUST_PROXY=1 أو داخل Cloud Run (K_SERVICE)
  const trustProxy = flag(o.trustProxy ?? e.TRUST_PROXY, Boolean(rawKService));
  const trustProxyHops = Math.max(1, Number(o.trustProxyHops ?? e.TRUST_PROXY_HOPS ?? 1) || 1);

  const smsProvider = String(
    o.smsProvider !== undefined ? o.smsProvider : (e.SMS_PROVIDER ?? (!enforcedProd ? 'console' : ''))
  ).trim().toLowerCase();

  const rawPort = o.port !== undefined ? o.port : e.PORT;
  const parsedPort = rawPort === undefined || rawPort === '' ? 3000 : Number(rawPort);
  const port = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 3000;
  const serveLegacySpa = o.serveLegacySpa !== undefined
    ? Boolean(o.serveLegacySpa)
    : ((isAiStudioHost || isCloudRunTemplateFallback) ? true : flag(e.SERVE_LEGACY_SPA, true));
  const rawFrontendRouting = o.frontendRouting !== undefined
    ? o.frontendRouting
    : ((isAiStudioHost || isCloudRunTemplateFallback) && serveLegacySpa
      ? 'hash'
      : (e.FRONTEND_ROUTING ?? (!serveLegacySpa && rawAppUrl && !isAiStudioPreview ? 'path' : 'hash')));
  const frontendRouting = String(rawFrontendRouting).trim().toLowerCase() === 'path' ? 'path' : 'hash';

  const supabaseUrl = String(o.supabaseUrl !== undefined ? o.supabaseUrl : (e.SUPABASE_URL || '')).trim().replace(/\/+$/, '');
  const supabaseAnonKey = String(o.supabaseAnonKey !== undefined ? o.supabaseAnonKey : (e.SUPABASE_PUBLISHABLE_KEY || e.SUPABASE_ANON_KEY || '')).trim();
  const supabaseServiceKey = String(o.supabaseServiceKey !== undefined ? o.supabaseServiceKey : (e.SUPABASE_SECRET_KEY || e.SUPABASE_SERVICE_ROLE_KEY || '')).trim();
  const supabaseStorageBucket = String(o.supabaseStorageBucket !== undefined ? o.supabaseStorageBucket : (e.SUPABASE_STORAGE_BUCKET || 'product-images')).trim();
  const supabaseBackupBucket = String(o.supabaseBackupBucket !== undefined ? o.supabaseBackupBucket : (e.SUPABASE_BACKUP_BUCKET || 'orderflow-backups')).trim();

  return Object.freeze({
    port,
    host: o.host || e.HOST || '0.0.0.0',
    dataDir,
    dbFile,
    databaseUrl,
    databaseSsl: String(o.databaseSsl ?? e.DATABASE_SSL ?? '').trim(),
    pgPoolMax: Math.max(2, Number(o.pgPoolMax ?? e.PG_POOL_MAX ?? 10) || 10),
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceKey,
    supabaseStorageBucket,
    supabaseBackupBucket,
    backupDir,
    uploadsDir,
    backupKeepCount: Math.max(1, Number(o.backupKeepCount ?? e.BACKUP_KEEP_COUNT ?? 7) || 7),
    backupEncryptionKey: String(o.backupEncryptionKey ?? e.BACKUP_ENCRYPTION_KEY ?? '').trim(),
    backupS3Endpoint: String(o.backupS3Endpoint ?? e.BACKUP_S3_ENDPOINT ?? '').trim(),
    backupS3Bucket: String(o.backupS3Bucket ?? e.BACKUP_S3_BUCKET ?? '').trim(),
    backupS3AccessKey: String(o.backupS3AccessKey ?? e.BACKUP_S3_ACCESS_KEY ?? '').trim(),
    backupS3Secret: String(o.backupS3Secret ?? e.BACKUP_S3_SECRET ?? '').trim(),
    backupS3Region: String(o.backupS3Region ?? e.BACKUP_S3_REGION ?? 'auto').trim(),
    autoSyncIntervalMin,
    publicDir: path.join(ROOT, 'public'),
    secret,
    sessionKey,
    receiptKey,
    encryptionKey,
    cookieName: 'omni_sid',
    secureCookie: flag(o.secureCookie ?? e.COOKIE_SECURE, isHttps),
    hsts: enforcedProd,
    allowIframe,
    isAiStudioHost,
    trustProxy,
    trustProxyHops,
    geminiKey: o.geminiKey ?? e.GEMINI_API_KEY ?? '',
    geminiModel: o.geminiModel || e.GEMINI_MODEL || 'gemini-2.5-flash',
    geminiImageModel: o.geminiImageModel || e.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image',
    ownerName: String(o.ownerName ?? e.OWNER_NAME ?? 'مالك منصة OrderFlow').trim(),
    ownerEmail,
    ownerPhone,
    hasExplicitOwnerEmail,
    hasExplicitOwnerPhone,
    ownerPassword,
    ownerForceReset: flag(o.ownerForceReset ?? e.OWNER_FORCE_RESET, false),
    moderatorName,
    moderatorEmail,
    moderatorPhone,
    moderatorPassword,
    adminPhone: String(o.adminPhone ?? ownerPhone ?? '').trim(),
    adminPassword: String(o.adminPassword ?? ownerPassword ?? ''),
    mailTransport: o.mailTransport || null,
    mailApiKey: String(o.mailApiKey ?? o.resendApiKey ?? e.RESEND_API_KEY ?? e.MAIL_API_KEY ?? '').trim(),
    mailApiUrl: String(o.mailApiUrl ?? e.MAIL_API_URL ?? 'https://api.resend.com/emails').trim(),
    mailFrom: String(o.mailFrom ?? e.MAIL_FROM ?? '').trim(),
    smtpHost: String(o.smtpHost ?? e.SMTP_HOST ?? '').trim(),
    smtpPort: Number(o.smtpPort ?? e.SMTP_PORT ?? 587) || 587,
    smtpUser: String(o.smtpUser ?? e.SMTP_USER ?? '').trim(),
    smtpPass: String(o.smtpPass ?? e.SMTP_PASS ?? '').trim(),
    smtpSecure: flag(o.smtpSecure ?? e.SMTP_SECURE, Number(o.smtpPort ?? e.SMTP_PORT ?? 587) === 465),
    smtpStartTls: flag(o.smtpStartTls ?? e.SMTP_STARTTLS, true),
    mailWebhookUrl: String(o.mailWebhookUrl ?? e.MAIL_WEBHOOK_URL ?? '').trim(),
    mailWebhookSecret: String(o.mailWebhookSecret ?? e.MAIL_WEBHOOK_SECRET ?? '').trim(),
    smsProvider,
    smsApiUrl: String(o.smsApiUrl ?? e.SMS_API_URL ?? '').trim(),
    smsApiKey: String(o.smsApiKey ?? e.SMS_API_KEY ?? '').trim(),
    smsSender: String(o.smsSender ?? e.SMS_SENDER ?? 'OrderFlow').trim(),
    smsBodyTemplate: String(o.smsBodyTemplate ?? e.SMS_BODY_TEMPLATE ?? '{"to":"{to}","message":"{message}","sender":"{sender}"}').trim(),
    twilioAccountSid: String(o.twilioAccountSid ?? e.TWILIO_ACCOUNT_SID ?? '').trim(),
    twilioAuthToken: String(o.twilioAuthToken ?? e.TWILIO_AUTH_TOKEN ?? '').trim(),
    twilioFrom: String(o.twilioFrom ?? e.TWILIO_FROM ?? '').trim(),
    platformTaxId: String(o.platformTaxId ?? e.PLATFORM_TAX_ID ?? '').trim(),
    platformLegalName: String(o.platformLegalName ?? e.PLATFORM_LEGAL_NAME ?? '').trim(),
    piiRetentionDays: Math.max(1, Number(o.piiRetentionDays ?? e.PII_RETENTION_DAYS ?? 30) || 30),
    alertWebhookUrl: String(o.alertWebhookUrl ?? e.ALERT_WEBHOOK_URL ?? '').trim(),
    errorWebhookUrl: String(o.errorWebhookUrl ?? e.ERROR_WEBHOOK_URL ?? '').trim(),
    turnstileSiteKey: String(o.turnstileSiteKey ?? e.TURNSTILE_SITE_KEY ?? '').trim(),
    turnstileSecretKey: String(o.turnstileSecretKey ?? e.TURNSTILE_SECRET_KEY ?? '').trim(),
    amazonPiiEnabled: flag(o.amazonPiiEnabled ?? e.AMAZON_PII_ENABLED, false),
    amazonAppId: String(o.amazonAppId ?? e.AMAZON_SP_APP_ID ?? '').trim(),
    amazonClientId: String(o.amazonClientId ?? e.AMAZON_LWA_CLIENT_ID ?? '').trim(),
    amazonClientSecret: String(o.amazonClientSecret ?? e.AMAZON_LWA_CLIENT_SECRET ?? '').trim(),
    courierWebhookSecret: String(o.courierWebhookSecret ?? e.COURIER_WEBHOOK_SECRET ?? '').trim(),
    courierWebhookSecrets: Object.freeze({
      bosta: String(o.courierWebhookSecrets?.bosta ?? e.COURIER_WEBHOOK_SECRET_BOSTA ?? '').trim(),
      aramex: String(o.courierWebhookSecrets?.aramex ?? e.COURIER_WEBHOOK_SECRET_ARAMEX ?? '').trim(),
      mylerz: String(o.courierWebhookSecrets?.mylerz ?? e.COURIER_WEBHOOK_SECRET_MYLERZ ?? '').trim()
    }),
    courierPollIntervalMin: Math.max(0, Number(o.courierPollIntervalMin ?? e.COURIER_POLL_INTERVAL_MIN ?? (dbFile === ':memory:' ? 0 : 60)) || 0),
    frontendRouting,
    serveLegacySpa,
    // تغيير الباقة دون دفع مسموح في بيئة التطوير غير المنشورة فقط
    allowPlanSelfService: flag(o.allowPlanSelfService ?? e.ALLOW_PLAN_SELF_SERVICE, !enforcedProd),
    allowedOrigins: String(o.allowedOrigins ?? e.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    appUrl: rawAppUrl,
    nodeEnv,
    production,
    deployed,
    enforcedProd,
    allowInsecureDev,
    allowDevDefaultOwner,
    payments: Object.freeze({
      // sandbox | hosted | kashier | اسم ملف داخل src/payments/providers — وفي الإنتاج/النشر لا شيء افتراضيًا حتى تُضبط بوابة حقيقية
      provider: String(o.paymentProvider ?? e.PAYMENT_PROVIDER ?? (enforcedProd ? '' : 'sandbox')).trim().toLowerCase(),
      allowSandboxInProduction: flag(o.paymentAllowSandbox ?? e.PAYMENT_ALLOW_SANDBOX, false),
      apiUrl: o.paymentApiUrl ?? e.PAYMENT_API_URL ?? '',
      apiKey: o.paymentApiKey ?? e.PAYMENT_API_KEY ?? '',
      webhookSecret: o.paymentWebhookSecret ?? e.PAYMENT_WEBHOOK_SECRET ?? '',
      signatureHeader: String(e.PAYMENT_SIGNATURE_HEADER || 'x-signature').toLowerCase(),
      signatureEncoding: e.PAYMENT_SIGNATURE_ENCODING === 'base64' ? 'base64' : 'hex',
      amountUnit: e.PAYMENT_AMOUNT_UNIT === 'minor' ? 'minor' : 'major',
      methods: String(e.PAYMENT_METHODS || 'wallet,kashier,instapay,card').split(',').map((s) => s.trim()).filter(Boolean),
      kashierMerchantId: String(o.kashierMerchantId ?? e.KASHIER_MERCHANT_ID ?? '').trim(),
      kashierApiKey: String(o.kashierApiKey ?? e.KASHIER_API_KEY ?? '').trim(),
      kashierMode: String(o.kashierMode ?? e.KASHIER_MODE ?? (enforcedProd ? 'live' : 'test')).trim().toLowerCase(),
      kashierAllowedMethods: String(o.kashierAllowedMethods ?? e.KASHIER_ALLOWED_METHODS ?? 'card,wallet').trim(),
      walletNumber: String(o.paymentWalletNumber ?? e.PAYMENT_WALLET_NUMBER ?? '').trim(),
      currency: 'EGP'
    }),
    maxDemos: +(o.maxDemos ?? e.MAX_DEMOS ?? 500),
    demoTtlSec: 24 * 3600,
    fetch: o.fetch || globalThis.fetch,
    dnsLookup: o.dnsLookup || null
  });
}

module.exports = { load, resolveServerRuntimeOverrides };
