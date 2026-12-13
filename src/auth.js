'use strict';
const crypto = require('node:crypto');
const { HttpError } = require('./util');
const { parseCookies } = require('./http');
const { ROLES, hasPermission } = require('./rbac');

const SCRYPT_PARAMS = Object.freeze({
  s1: { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
  s2: { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }
});
const CURRENT_SCRYPT_VER = 's2';

const scrypt = (pw, salt, params = SCRYPT_PARAMS[CURRENT_SCRYPT_VER]) => new Promise((resolve, reject) =>
  crypto.scrypt(pw.normalize('NFKC'), salt, 64, params, (e, k) => (e ? reject(e) : resolve(k))));

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${CURRENT_SCRYPT_VER}$${salt.toString('base64')}$${(await scrypt(pw, salt)).toString('base64')}`;
}

function hashPasswordSync(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw.normalize('NFKC'), salt, 64, SCRYPT_PARAMS[CURRENT_SCRYPT_VER]);
  return `${CURRENT_SCRYPT_VER}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(pw, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 3) return false;
  const [ver, salt, hash] = parts;
  const params = Object.hasOwn(SCRYPT_PARAMS, ver) ? SCRYPT_PARAMS[ver] : null;
  if (!params || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(pw, Buffer.from(salt, 'base64'), params);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function needsPasswordRehash(stored) {
  return typeof stored === 'string' && stored.startsWith('s1$');
}

const b64 = (b) => Buffer.from(b).toString('base64url');
const mac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest();

function signToken(secret, payload) {
  const body = b64(JSON.stringify(payload));
  return `${body}.${b64(mac(secret, body))}`;
}

function verifyToken(secret, token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const good = mac(secret, body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== good.length || !crypto.timingSafeEqual(given, good)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p.e > Date.now() / 1000 ? p : null;
  } catch { return null; }
}

const cookie = (name, value, { maxAge, secure, allowIframe = false }) => {
  if (allowIframe && secure) {
    return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=${maxAge}`;
  }
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
};

/* ==========================================================================
   المصادقة الثنائية القياسية TOTP (RFC 6238 / HMAC-SHA1 عبر node:crypto فقط)
   ========================================================================== */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const cleanStr = String(str || '').toUpperCase().replace(/[\s=-]+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of cleanStr) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('مفتاح Base32 غير صالح');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

function generateTotpCode(secretBase32, timestampMs = Date.now(), stepSec = 30, digits = 6) {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(binCode % (10 ** digits)).padStart(digits, '0');
}

function normalizeTotpInput(raw) {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\s-]+/g, '');
}

/**
 * يتحقق من رمز TOTP ويعيد رقم الخطوة الزمنية (time step) المطابق (عدد صحيح موجب) لمنع إعادة الاستخدام (replay)،
 * أو false عند عدم المطابقة.
 */
function verifyTotpCode(secretBase32, inputCode, { window = 1, timestampMs = Date.now(), stepSec = 30, digits = 6 } = {}) {
  const code = normalizeTotpInput(inputCode);
  if (!/^\d{6,8}$/.test(code) || code.length !== digits) return false;
  const givenBuf = Buffer.from(code, 'utf8');
  const baseStep = Math.floor(timestampMs / 1000 / stepSec);
  for (let delta = -window; delta <= window; delta++) {
    const step = baseStep + delta;
    const expected = generateTotpCode(secretBase32, step * stepSec * 1000, stepSec, digits);
    const expBuf = Buffer.from(expected, 'utf8');
    if (givenBuf.length === expBuf.length && crypto.timingSafeEqual(givenBuf, expBuf)) return step;
  }
  return false;
}

function generateRecoveryCodes(count = 10) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j++) raw += RECOVERY_ALPHABET[bytes[j] % RECOVERY_ALPHABET.length];
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

function normalizeRecoveryCode(raw) {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

function buildTotpUri({ secret, accountName, issuer = 'OrderFlow' }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(String(accountName || 'user'))}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

/** حارس صلاحية المالك الوحيد — يعيد 404 لإخفاء وجود لوحة المالك عن غير المصرح لهم */
function requireOwner(user) {
  if (!user || user._readOnly || user.role !== ROLES.OWNER || user.status !== 'active') {
    throw new HttpError(404, 'الصفحة غير موجودة');
  }
  return user;
}

/** حارس صلاحية المشرف — يعيد 404 لغير المشرفين */
function requireModerator(user) {
  if (!user || user._readOnly || user.role !== ROLES.MODERATOR || user.status !== 'active') {
    throw new HttpError(404, 'الصفحة غير موجودة');
  }
  return user;
}

/** حارس صلاحية مهمة محددة للمشرف (تعود 403 للمشرف عندما يعطّل المالك المهمة) */
function requirePermission(user, permKey) {
  if (!hasPermission(user, permKey)) {
    throw new HttpError(403, 'هذه الصلاحية غير مفعّلة لحسابك حاليًا. راجع مالك المنصة.', { code: 'PERMISSION_DENIED', permission: permKey });
  }
  return user;
}

/** توافق مع الاسم القديم (حصريًا للمالك) */
const requireAdmin = requireOwner;

/** إدارة جلسة المستخدم عبر كوكي موقَّع HttpOnly ودعم X-Impersonate-Token (بدون أي تمرير للتوكن في رابط URL) */
function createSession(cfg, q) {
  const signingKey = cfg.sessionKey || cfg.secret;

  const inspectToken = async (token) => {
    if (!token) return { user: null, revoked: false, reason: 'missing' };
    const p = verifyToken(signingKey, token);
    if (!p || p.purpose === '2fa_challenge') return { user: null, revoked: false, reason: 'invalid' };
    const u = await q('SELECT * FROM users WHERE id = ?').get(p.u);
    if (!u) return { user: null, revoked: true, reason: 'deleted' };
    if (u.token_ver !== p.v) return { user: null, revoked: true, reason: 'revoked' };
    if (p.r && u.role !== p.r) return { user: null, revoked: true, reason: 'role_changed' };
    if (p.impBy) {
      const owner = await q('SELECT id, role, status, token_ver FROM users WHERE id = ?').get(p.impBy);
      if (!owner || owner.role !== ROLES.OWNER || owner.status !== 'active' || p.impV === undefined || owner.token_ver !== p.impV) {
        return { user: null, revoked: true, reason: 'impersonator_revoked' };
      }
      return { user: { ...u, _impersonatedBy: owner.id, _readOnly: true }, revoked: false, reason: 'ok' };
    }
    if (u.status !== 'active') {
      return { user: null, revoked: true, reason: u.status };
    }
    if (p.setup2fa === 1) {
      return { user: { ...u, _setup2fa: true }, revoked: false, reason: 'setup2fa' };
    }
    return { user: u, revoked: false, reason: 'ok' };
  };

  const extractTokens = (req) => {
    const tokens = [];
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) tokens.push(authHeader.slice(7).trim());
    if (req.headers['x-omni-token']) tokens.push(String(req.headers['x-omni-token']).trim());
    const ck = parseCookies(req.headers.cookie)[cfg.cookieName];
    if (ck) tokens.push(ck);
    return tokens;
  };

  const inspect = async (req) => {
    if (req.headers['x-impersonate-token'] !== undefined) {
      const impToken = String(req.headers['x-impersonate-token'] || '').trim();
      if (!impToken) {
        return { user: null, revoked: true, reason: 'impersonation_invalid', isImpersonation: true };
      }
      const impRes = await inspectToken(impToken);
      if (impRes.user && impRes.user._impersonatedBy) return { ...impRes, isImpersonation: true };
      return {
        user: null,
        revoked: true,
        reason: impRes.revoked ? impRes.reason : 'impersonation_invalid',
        isImpersonation: true
      };
    }
    let sawRevoked = null;
    for (const token of extractTokens(req)) {
      const res = await inspectToken(token);
      if (res.user) return res;
      if (res.revoked && !sawRevoked) sawRevoked = res;
    }
    return sawRevoked || { user: null, revoked: false, reason: 'none' };
  };

  return {
    issue(res, user, { setup2fa = false } = {}) {
      const isPrivileged = user.role === ROLES.OWNER || user.role === ROLES.MODERATOR;
      // مدة جلسة أقصر للحسابات الإدارية (12 ساعة) مقابل 14 يومًا للعملاء و24 ساعة للتجريبي و15 دقيقة لإعداد 2FA الإلزامي
      const maxAge = setup2fa ? 900 : (user.is_demo ? cfg.demoTtlSec : (isPrivileged ? 12 * 3600 : 14 * 86400));
      const nowSec = Math.floor(Date.now() / 1000);
      const claims = {
        u: user.id,
        v: user.token_ver,
        r: user.role,
        iat: nowSec,
        jti: crypto.randomBytes(8).toString('hex'),
        e: nowSec + maxAge
      };
      if (setup2fa) claims.setup2fa = 1;
      const token = signToken(signingKey, claims);
      res.setHeader('Set-Cookie', cookie(cfg.cookieName, token, { maxAge, secure: cfg.secureCookie, production: cfg.production, enforcedProd: cfg.enforcedProd, allowIframe: cfg.allowIframe }));
      return token;
    },
    issue2faChallenge(user) {
      const nowSec = Math.floor(Date.now() / 1000);
      return signToken(signingKey, {
        purpose: '2fa_challenge',
        u: user.id,
        v: user.token_ver,
        r: user.role,
        iat: nowSec,
        e: nowSec + 300
      });
    },
    async verify2faChallenge(token) {
      const p = verifyToken(signingKey, token);
      if (!p || p.purpose !== '2fa_challenge') return null;
      const u = await q('SELECT * FROM users WHERE id = ?').get(p.u);
      if (!u || u.token_ver !== p.v || u.status !== 'active') return null;
      return u;
    },
    issueImpersonation(ownerUser, targetUser) {
      const maxAge = 3600;
      const nowSec = Math.floor(Date.now() / 1000);
      return signToken(signingKey, {
        u: targetUser.id,
        v: targetUser.token_ver,
        r: targetUser.role,
        impBy: ownerUser.id,
        impV: ownerUser.token_ver,
        ro: 1,
        iat: nowSec,
        e: nowSec + maxAge
      });
    },
    clear(res) {
      res.setHeader('Set-Cookie', cookie(cfg.cookieName, '', { maxAge: 0, secure: cfg.secureCookie, production: cfg.production, enforcedProd: cfg.enforcedProd, allowIframe: cfg.allowIframe }));
    },
    inspect,
    async read(req) {
      return (await inspect(req)).user;
    }
  };
}

module.exports = {
  hashPassword,
  hashPasswordSync,
  verifyPassword,
  needsPasswordRehash,
  signToken,
  verifyToken,
  parseCookies,
  cookie,
  base32Encode,
  base32Decode,
  generateTotpSecret,
  generateTotpCode,
  normalizeTotpInput,
  verifyTotpCode,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  buildTotpUri,
  requireOwner,
  requireModerator,
  requirePermission,
  requireAdmin,
  createSession
};
