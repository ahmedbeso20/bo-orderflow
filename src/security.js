'use strict';
// وحدة التشفير وتقوية أمان البيانات والطلبات (AES-256-GCM + HKDF + حماية تلوث النموذج الأولي + كلمات المرور الضعيفة)
const crypto = require('node:crypto');
const { HttpError } = require('./util');

const ENC_PREFIX = 'enc:v1:';
const KDF_SALT = Buffer.from('orderflow-security-kdf-salt-v1', 'utf8');

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const WEAK_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', '01234567', '012345678', '12341234',
  '11111111', '00000000', '87654321', '987654321', '123456789a', '12345678a',
  'password', 'password1', 'password123', 'password1234', 'pass1234', 'pass@123',
  'qwerty12', 'qwerty123', 'qwertyui', 'qwertyuiop', 'admin123', 'admin1234',
  'admin12345', 'admin@123', 'welcome1', 'welcome123', 'iloveyou', 'abc12345',
  'abcdef12', 'abcdefgh', 'letmein1', 'orderflow', 'orderflow123', 'orderflow2026',
  'egypt123', 'egypt1234', 'cairo123', 'mohamed1', 'ahmed123', 'p@ssw0rd', 'p@ssword'
]);

const SEQUENTIAL_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';

/** يشتق مفتاحًا فرعيًا مستقلًا لكل غرض أمني باستخدام HKDF-SHA256 */
function deriveSubkey(masterSecret, purpose, length = 32) {
  const ikm = Buffer.from(String(masterSecret || ''), 'utf8');
  const info = Buffer.from(`orderflow:${String(purpose || 'default')}`, 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', ikm, KDF_SALT, info, length));
}

const ENC_FORMAT_RE = /^enc:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]+$/;
const MISMATCH_LOG_INTERVAL_MS = 10 * 60_000;
let lastDecryptMismatchLogMs = 0;

/** تشفير حقول قاعدة البيانات الحساسة أثناء السكون (Encryption at Rest) بخوارزمية AES-256-GCM */
function createFieldCipher(keyMaterial, { onDecryptFailure } = {}) {
  const key = Buffer.isBuffer(keyMaterial) && keyMaterial.length === 32
    ? keyMaterial
    : deriveSubkey(keyMaterial, 'db-field-aes256gcm-v1', 32);

  const isEncrypted = (value) => typeof value === 'string' && ENC_FORMAT_RE.test(value);

  function decryptEnvelope(str) {
    const parts = str.slice(ENC_PREFIX.length).split(':');
    if (parts.length !== 3) throw new Error('صيغة البيانات المشفرة غير صالحة');
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const data = Buffer.from(parts[2], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('طول IV أو AuthTag غير صالح');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }

  function isAuthenticCiphertext(str) {
    if (!isEncrypted(str)) return false;
    try {
      decryptEnvelope(str);
      return true;
    } catch {
      return false;
    }
  }

  function reportMismatch() {
    const now = Date.now();
    if (now - lastDecryptMismatchLogMs >= MISMATCH_LOG_INTERVAL_MS) {
      lastDecryptMismatchLogMs = now;
      console.error('DATA_ENCRYPTION_KEY mismatch');
    }
    if (typeof onDecryptFailure === 'function') {
      try { onDecryptFailure(); } catch { /* ignore */ }
    }
  }

  function encryptRaw(plaintext) {
    if (plaintext === null || plaintext === undefined) return '';
    const str = String(plaintext);
    if (!str) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${enc.toString('base64url')}`;
  }

  function encrypt(plaintext) {
    if (plaintext === null || plaintext === undefined) return '';
    const str = String(plaintext);
    if (!str) return '';
    if (isAuthenticCiphertext(str)) return str;
    return encryptRaw(str);
  }

  function decrypt(value, { strict = false } = {}) {
    if (value === null || value === undefined) return '';
    const str = String(value);
    if (!str) return '';
    // توافق رجعي مع القيم النصية القديمة المخزّنة قبل تفعيل التشفير
    if (!str.startsWith(ENC_PREFIX)) return str;
    try {
      return decryptEnvelope(str);
    } catch (err) {
      reportMismatch();
      if (strict) throw new Error('DATA_ENCRYPTION_KEY mismatch', { cause: err });
      return '';
    }
  }

  const blindKey = deriveSubkey(key, 'blind-index-hmac-v1', 32);

  function computeBlindIndex(value) {
    return blindIndex(blindKey, value);
  }

  return Object.freeze({ encrypt, encryptRaw, decrypt, isEncrypted, blindIndex: computeBlindIndex });
}

/** فهرس أعمى حتمي (HMAC-SHA256) يتيح البحث الدقيق عن الحقول المشفّرة مثل الرقم الضريبي دون كشف النص الصريح */
function blindIndex(keyMaterial, value) {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-]+/g, '');
  if (!normalized) return '';
  const key = Buffer.isBuffer(keyMaterial) && keyMaterial.length === 32
    ? keyMaterial
    : deriveSubkey(keyMaterial, 'blind-index-hmac-v1', 32);
  return crypto.createHmac('sha256', key).update(normalized, 'utf8').digest('hex');
}

/** تنظيف كائنات JSON لمنع هجمات تلوث النموذج الأولي (Prototype Pollution) وهجمات التعشيش العميق */
function sanitizePayload(input, { maxDepth = 12, maxKeys = 500 } = {}) {
  let keyCount = 0;

  function walk(val, depth) {
    if (depth > maxDepth) {
      throw new HttpError(400, 'بنية الطلب متداخلة أكثر من الحد المسموح');
    }
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) {
      if (val.length > 200) throw new HttpError(400, 'عدد العناصر في القائمة يتجاوز الحد المسموح');
      return val.map((item) => walk(item, depth + 1));
    }
    const cleanObj = Object.create(null);
    for (const [k, v] of Object.entries(val)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      keyCount += 1;
      if (keyCount > maxKeys) {
        throw new HttpError(400, 'عدد حقول الطلب يتجاوز الحد المسموح');
      }
      cleanObj[k] = walk(v, depth + 1);
    }
    return Object.assign({}, cleanObj);
  }

  return walk(input, 0);
}

/** فحص قوة كلمة المرور ضد الكلمات الشائعة والأنماط المتكررة والمتسلسلة */
function isWeakPassword(pw) {
  const s = String(pw || '');
  const lower = s.trim().toLowerCase();
  if (WEAK_PASSWORDS.has(lower)) return true;
  if (/^(.)\1+$/.test(s)) return true;
  if (lower.length >= 8 && (SEQUENTIAL_CHARS.includes(lower) || SEQUENTIAL_CHARS.split('').reverse().join('').includes(lower))) return true;
  return false;
}

/** حصر تمرير رمز الجلسة في رابط URL على مسارات التصدير والطباعة فقط لمنع تسريب التوكن */
const DOWNLOAD_TOKEN_PATHS = [
  /^\/api\/orders\/export\.csv$/,
  /^\/api\/products\/export\.csv$/,
  /^\/api\/orders\/awb$/,
  /^\/api\/orders\/\d+\/invoice$/,
  /^\/api\/billing\/payments\/\d+\/receipt$/
];

function isDownloadTokenAllowedPath(pathname) {
  return DOWNLOAD_TOKEN_PATHS.some((re) => re.test(String(pathname || '')));
}

module.exports = {
  ENC_PREFIX,
  deriveSubkey,
  createFieldCipher,
  blindIndex,
  sanitizePayload,
  isWeakPassword,
  isDownloadTokenAllowedPath
};
