'use strict';
const crypto = require('node:crypto');
const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const { HttpError, bad, round2, nowIso, parseJson } = require('../util');
const { MARKETS, PLANS } = require('../domain');
const { consumeFifoCost, restoreFifoBatches, parseAmazonFinancialEvents } = require('../profit-engine');

const INVENTORY_BACKOFF_SECONDS = [15, 60, 300, 900];

function pushInventoryHttpError(providerLabel, res, action = 'دفع المخزون') {
  const status = Number(res?.status || 0);
  const msg = `${providerLabel}: فشل ${action} (HTTP ${status || 'ERR'})`;
  const err = new Error(msg);
  err.statusCode = status;
  err.retryable = status === 0 || status === 429 || status >= 500;
  if (status === 401 || status === 403) err.authFailure = true;
  return err;
}

const PLATFORM_KEYS = ['a', 'n', 'j', 't', 'k'];
const PLATFORM_SOURCE = Object.freeze({ a: 'amazon', n: 'noon', j: 'jumia', t: 'trendyol', k: 'kenzz' });
const DEFAULT_PLATFORM_COURIER = Object.freeze({
  a: 'أمازون FBA',
  n: 'نون Express',
  j: 'جوميا Express',
  t: 'ترينديول شحن',
  k: 'كنز شحن'
});
const REQUEST_TIMEOUT_MS = 12_000;

/**
 * تعريف حقول الربط الرسمية لكل منصة بيع (تُعرض ديناميكيًا في شاشة التكاملات)
 * secret: true => يُشفَّر بـ AES-256-GCM في قاعدة البيانات ولا يُعاد أبدًا بالنص الصريح للواجهة
 */
const PLATFORM_SCHEMAS = Object.freeze({
  a: {
    key: 'a',
    name: 'أمازون مصر (Amazon SP-API)',
    docsUrl: 'https://developer-docs.amazon.com/sp-api/docs',
    authMethod: 'LWA OAuth2 Refresh Token -> x-amz-access-token',
    docsHint: 'احصل على مفاتيح LWA و Refresh Token من Seller Central ← Apps & Services ← Develop Apps. يدعم FBA و FBM وتقارير الأسعار الفعلية.',
    defaultBaseUrl: 'https://sellingpartnerapi-eu.amazon.com',
    sandboxBaseUrl: 'https://sandbox.sellingpartnerapi-eu.amazon.com',
    sandboxUnverified: false,
    fields: [
      { name: 'sellerId', label: 'معرّف البائع (Seller ID)', placeholder: 'مثال: A2EUQ1WTGCTBG2', required: true, secret: false },
      { name: 'marketplaceId', label: 'معرّف سوق مصر (Marketplace ID)', placeholder: 'ARBP9OOSHTCHU', defaultValue: 'ARBP9OOSHTCHU', required: false, secret: false },
      { name: 'clientId', label: 'LWA Client ID', placeholder: 'amzn1.application-oa2-client.xxxx', required: true, secret: false },
      { name: 'clientSecret', label: 'LWA Client Secret', placeholder: 'amzn1.oa2-cs.v1.xxxx', required: true, secret: true },
      { name: 'refreshToken', label: 'LWA Refresh Token', placeholder: 'Atzr|IwEBIA...', required: true, secret: true }
    ]
  },
  n: {
    key: 'n',
    name: 'نون مصر والخليج (Noon Partners API)',
    docsUrl: 'https://docs.noon.partners/',
    authMethod: 'JWT (RS256/HS256) login -> Session Cookie (Set-Cookie) + X-Project + User-Agent',
    docsHint: 'أنشئ Service Account Key من Noon Seller Lab ← API Keys، ويمكنك لصق المفتاح الخاص PEM أو ملف JSON مباشرةً.',
    defaultBaseUrl: 'https://noon-api-gateway.noon.partners',
    sandboxBaseUrl: 'https://noon-api-gateway.noon.partners',
    sandboxUnverified: true,
    fields: [
      { name: 'projectCode', label: 'كود المشروع (Project Code)', placeholder: 'مثال: PRJ1234', required: true, secret: false },
      { name: 'keyId', label: 'معرّف المفتاح (Key ID)', placeholder: 'مثال: noon_partner_key_01', required: true, secret: false },
      { name: 'privateKey', label: 'المفتاح الخاص (Private Key PEM أو JSON Key أو API Secret)', placeholder: '-----BEGIN PRIVATE KEY----- أو {"private_key":...}', required: true, secret: true, multiline: true },
      { name: 'baseUrl', label: 'رابط البوابة (اختياري)', placeholder: 'https://noon-api-gateway.noon.partners', defaultValue: 'https://noon-api-gateway.noon.partners', required: false, secret: false, isUrl: true }
    ]
  },
  j: {
    key: 'j',
    name: 'جوميا مصر (Jumia Vendor Center API)',
    docsUrl: 'https://vendorcenter.jumia.com/api-docs/',
    authMethod: 'OAuth2 Self-Authorization Refresh Token (مع تدوير وحفظ تلقائي) -> Bearer JWT',
    docsHint: 'أنشئ تطبيق Self Authorization من Jumia Vendor Center ← Settings ← Applications ← Generate Token. يتم تدوير وحفظ الـ Refresh Token الجديد تلقائيًا بعد كل اتصال.',
    defaultBaseUrl: 'https://vendor-api.jumia.com',
    sandboxBaseUrl: 'https://vendor-api-staging.jumia.com',
    sandboxUnverified: false,
    fields: [
      { name: 'shopId', label: 'معرّف المتجر (Shop ID — اختياري، يُكتشف تلقائيًا)', placeholder: 'اتركه فارغًا للاكتشاف التلقائي أو أدخل Shop ID', required: false, secret: false },
      { name: 'clientId', label: 'معرّف التطبيق (Client ID)', placeholder: 'مثال: jumia-client-xxxx', required: true, secret: false },
      { name: 'apiKey', label: 'رمز التحديث (OAuth2 Refresh Token)', placeholder: 'أدخل Refresh Token من Vendor Center', required: true, secret: true },
      { name: 'baseUrl', label: 'رابط Jumia API (اختياري)', placeholder: 'https://vendor-api.jumia.com', defaultValue: 'https://vendor-api.jumia.com', required: false, secret: false, isUrl: true }
    ]
  },
  t: {
    key: 't',
    name: 'ترينديول (Trendyol Supplier API v2)',
    docsUrl: 'https://developers.trendyol.com/en',
    authMethod: 'HTTP Basic Auth (apiKey:apiSecret) + User-Agent + storeFrontCode (Order V2)',
    docsHint: 'احصل على Supplier ID و API Key و API Secret من Trendyol Partner Panel ← Account Info ← Integration Info. يدعم Order V2 وسحب المرتجعات تلقائيًا.',
    defaultBaseUrl: 'https://apigw.trendyol.com',
    sandboxBaseUrl: 'https://stageapigw.trendyol.com',
    sandboxUnverified: false,
    fields: [
      { name: 'supplierId', label: 'معرّف المورّد (Supplier ID)', placeholder: 'مثال: 123456', required: true, secret: false },
      { name: 'apiKey', label: 'مفتاح الربط (API Key)', placeholder: 'أدخل Trendyol API Key', required: true, secret: true },
      { name: 'apiSecret', label: 'الرمز السري (API Secret)', placeholder: 'أدخل Trendyol API Secret', required: true, secret: true },
      { name: 'storeFrontCode', label: 'كود الدولة / السوق (storeFrontCode)', placeholder: 'EG أو TR', defaultValue: 'EG', required: false, secret: false }
    ]
  },
  k: {
    key: 'k',
    name: 'كنز مصر (Kenzz Partner API)',
    docsUrl: 'https://kenzz.com/partners',
    authMethod: 'Bearer Partner API Key + X-Store-Id (+ optional X-Api-Secret)',
    docsHint: 'احصل على رابط Partner API ومفتاح الربط من مدير حسابك في فريق شركاء Kenzz Egypt، ويمكنك تعديل رابط البوابة إذا زوّدك الفريق بنطاق مخصص.',
    defaultBaseUrl: 'https://partners-api.kenzz.com/v1',
    sandboxBaseUrl: 'https://sandbox-partners-api.kenzz.com/v1',
    sandboxUnverified: true,
    fields: [
      { name: 'storeId', label: 'معرّف المتجر (Store ID)', placeholder: 'مثال: KNZ-EG-8821', required: true, secret: false },
      { name: 'apiKey', label: 'مفتاح الربط (Partner API Key)', placeholder: 'knz_live_xxxx', required: true, secret: true },
      { name: 'apiSecret', label: 'الرمز السري (API Secret — اختياري)', placeholder: 'اتركه فارغًا إن لم يُطلب', required: false, secret: true },
      { name: 'baseUrl', label: 'رابط Kenzz API (اختياري)', placeholder: 'https://partners-api.kenzz.com/v1', defaultValue: 'https://partners-api.kenzz.com/v1', required: false, secret: false, isUrl: true }
    ]
  }
});

/**
 * توحيد حالات الطلب عبر جميع الأسواق الخمسة إلى حالات OrderFlow:
 * 0 = قيد التجهيز، 1 = تم الشحن، 2 = تم التسليم، 3 = مرتجع، 4 = ملغي
 */
function normalizeMarketplaceStatus(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  if (/return|refund|rto|rejectedbybuyer|undeliveredandreturned|failed[_\s-]?delivery|returnedtoseller|returningtoseller/i.test(s)) return 3;
  if (/cancel|unsupplied|void/i.test(s)) return 4;
  if (/deliver|completed/i.test(s)) return 2;
  if (/ship|transit|picked|dispatched|out[\s_-]*for[\s_-]*delivery|in[\s_-]*cargo/i.test(s)) return 1;
  return 0;
}

/**
 * تحليل ملفات TSV (مثل تقرير Amazon SP-API GET_MERCHANT_LISTINGS_ALL_DATA)
 */
function parseTsv(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0].split('\t').map((h) => h.trim().toLowerCase());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      if (headers[j]) obj[headers[j]] = (cols[j] ?? '').trim();
    }
    rows.push(obj);
  }
  return rows;
}

/**
 * تحويل التاريخ الوارد من المنصات بأمان إلى صيغة ISO (يعود إلى الوقت الحالي عند القيم غير الصالحة)
 */
function safeIsoDate(raw) {
  if (!raw) return nowIso();
  const val = typeof raw === 'string' && /^\d{11,13}$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  const d = new Date(val);
  return Number.isFinite(d.getTime()) ? d.toISOString() : nowIso();
}

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function expandIpv6ToHextets(ip) {
  let working = ip;
  if (working.includes('.')) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Part = working.slice(lastColon + 1);
    if (net.isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const totalGiven = left.length + right.length;
  if (halves.length === 1 && totalGiven !== 8) return null;
  if (halves.length === 2 && totalGiven >= 8) return null;
  const missing = halves.length === 2 ? 8 - totalGiven : 0;
  const parts = [...left, ...new Array(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const hextets = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(parseInt(part, 16));
  }
  return hextets;
}

/**
 * فحص عناوين IPv4/IPv6 الخاصة أو المحلية أو المحجوزة (لمنع SSRF و DNS Rebinding — يفشل مغلقًا لأي صيغة غير صالحة)
 */
function isPrivateOrReservedIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1).trim();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx).trim();
  if (!ip) return true;
  const ipVersion = net.isIP(ip);
  if (ipVersion === 0) return true;
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (ipVersion === 6) {
    const h = expandIpv6ToHextets(ip);
    if (!h) return true;
    const first96Zero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    // ::/128، ::1/128، وعناوين IPv4-compatible المهجورة (::a.b.c.d / ::/96)
    if (first96Zero) return true;
    // عناوين IPv4-mapped (::ffff:0:0/96) بأي تمثيل موسّع أو سداسي عشر
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      const v4 = `${(h[6] >> 8) & 255}.${h[6] & 255}.${(h[7] >> 8) & 255}.${h[7] & 255}`;
      return isPrivateOrReservedIpv4(v4);
    }
    // IPv4-translated (::ffff:0:0:0/96)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true;
    // Discard-Only (100::/64)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true;
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
    // Teredo (2001:0000::/32)، Benchmarking (2001:0002::/48)، Documentation (2001:db8::/32)
    if (h[0] === 0x2001 && h[1] === 0x0000) return true;
    if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return true;
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
    // 6to4 (2002::/16)
    if (h[0] === 0x2002) return true;
    // Unique local (fc00::/7)، Link-local (fe80::/10)، Site-local (fec0::/10)، Multicast (ff00::/8)
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    if ((h[0] & 0xffc0) === 0xfec0) return true;
    if ((h[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

/**
 * حماية SSRF صارمة: السماح فقط بروابط HTTPS عامة ومنع العناوين المحلية أو الشبكات الداخلية
 */
function assertSafeExternalUrl(raw, label = 'رابط الـ API') {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw bad(`${label}: صيغة الرابط غير صحيحة`);
  }
  if (u.protocol !== 'https:') {
    throw bad(`${label}: يجب أن يبدأ الرابط ببروتوكول https:// الآمن فقط`);
  }
  if (u.username || u.password) {
    throw bad(`${label}: لا يُسمح بتضمين بيانات مصادقة داخل الرابط`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw bad(`${label}: غير مسموح بالاتصال بعناوين محلية أو داخلية`);
  }
  const ipHost = host.includes('%') ? host.slice(0, host.indexOf('%')) : host;
  if (net.isIP(ipHost) && isPrivateOrReservedIp(host)) {
    throw bad(`${label}: غير مسموح بالاتصال بعناوين IP خاصة أو محلية`);
  }
  return u.toString().replace(/\/+$/, '');
}

/**
 * تنظيف روابط التتبع/البوالص الواردة من شركات الشحن والأسواق: يسمح بـ https:// عام فقط ويمنع javascript:/data:/الشبكات الداخلية
 */
function safeTrackingUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 400) return '';
  try {
    return assertSafeExternalUrl(s, 'رابط التتبع');
  } catch {
    return '';
  }
}

/**
 * فحص SSRF مع حل DNS فعلي وإرجاع أول عنوان IP عام موثّق لتثبيته في الاتصال (منع DNS Rebinding TOCTOU)
 */
async function resolveAndVerifyPublicAddress(raw, label = 'رابط الـ API', { lookupFn } = {}) {
  const normalized = assertSafeExternalUrl(raw, label);
  if (!normalized) return { url: '', address: '', family: 0 };
  const u = new URL(normalized);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const ipVer = net.isIP(host);
  if (ipVer) return { url: normalized, address: host, family: ipVer };

  const resolver = typeof lookupFn === 'function' ? lookupFn : dns.promises.lookup;
  let records;
  try {
    records = await resolver(host, { all: true });
  } catch (err) {
    throw new HttpError(400, `${label}: تعذّر التحقق من عنوان النطاق عبر DNS (${err?.code || 'DNS_ERROR'})`);
  }
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (!list.length) {
    throw bad(`${label}: لم يُرجع النطاق أي عنوان IP صالح`);
  }
  let chosen = null;
  for (const rec of list) {
    const addr = typeof rec === 'string' ? rec : rec?.address;
    if (!addr || isPrivateOrReservedIp(addr)) {
      throw bad(`${label}: غير مسموح بالاتصال بنطاق يؤول إلى عنوان IP خاص أو محلي`);
    }
    if (!chosen) {
      chosen = { address: addr, family: (typeof rec === 'object' && rec?.family) || net.isIP(addr) || 4 };
    }
  }
  return { url: normalized, address: chosen.address, family: chosen.family };
}

/**
 * فحص SSRF مع حل DNS فعلي لمنع هجمات DNS Rebinding قبل تنفيذ أي طلب خارجي
 */
async function assertSafeExternalUrlWithDns(raw, label = 'رابط الـ API', { lookupFn } = {}) {
  const resolved = await resolveAndVerifyPublicAddress(raw, label, { lookupFn });
  return resolved.url;
}

const MAX_JSON_RESPONSE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_RAW_DOWNLOAD_BYTES = 15 * 1024 * 1024;  // 15MB compressed/raw
const MAX_GUNZIP_OUTPUT_BYTES = 25 * 1024 * 1024; // 25MB max gunzip output (anti-gzip-bomb)
const NATIVE_FETCH = globalThis.fetch;
const GUARDED_META = Symbol('orderflow.guardedFetchMeta');

function isNativeFetchFn(fn) {
  if (!fn) return true;
  const base = fn[GUARDED_META] ? fn[GUARDED_META].rawFetch : fn;
  return !base || base === NATIVE_FETCH;
}

function getFetchDnsLookup(fn, explicitLookup) {
  if (typeof explicitLookup === 'function') return explicitLookup;
  const attached = fn && fn[GUARDED_META] ? fn[GUARDED_META].dnsLookup : null;
  return typeof attached === 'function' ? attached : null;
}

function getRawFetchFn(fn) {
  if (!fn) return NATIVE_FETCH;
  return (fn[GUARDED_META] ? fn[GUARDED_META].rawFetch : fn) || NATIVE_FETCH;
}

/**
 * إنشاء غلاف fetch يحفظ مرجع الدالة الأصلية و dnsLookup حتى تستمر callJson/callRaw
 * في توجيه الطلبات الأصلية عبر pinnedHttpsRequest مع تثبيت الـ IP.
 */
function createGuardedFetch(rawFetch, dnsLookup = null, label = 'رابط الـ API') {
  const underlying = rawFetch || NATIVE_FETCH;
  const lookupFn = typeof dnsLookup === 'function' ? dnsLookup : null;
  if (!lookupFn && underlying === NATIVE_FETCH) return NATIVE_FETCH;
  const wrapped = async (url, init = {}) => {
    const resolved = lookupFn || underlying === NATIVE_FETCH
      ? await resolveAndVerifyPublicAddress(url, label, { lookupFn })
      : null;
    if (underlying === NATIVE_FETCH) {
      const res = await pinnedHttpsRequest(url, init, resolved);
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text: async () => res.buffer.toString('utf8'),
        json: async () => JSON.parse(res.buffer.toString('utf8')),
        arrayBuffer: async () => res.buffer.buffer.slice(res.buffer.byteOffset, res.buffer.byteOffset + res.buffer.byteLength)
      };
    }
    return underlying(url, init);
  };
  wrapped[GUARDED_META] = { rawFetch: underlying, dnsLookup: lookupFn, label };
  return wrapped;
}

/**
 * قراءة استجابة fetch مع فرض حد أقصى للحجم بالبث التدفقّي (getReader) لتجنب استهلاك الذاكرة غير المحدود
 */
async function readResponseBuffer(res, maxBytes, tooLargeMsg, { preferTextFallback = false } = {}) {
  const contentLen = Number(getHeader(res?.headers, 'content-length'));
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    if (res?.body && typeof res.body.cancel === 'function') {
      try { await res.body.cancel(); } catch (_) {}
    }
    throw new HttpError(502, tooLargeMsg);
  }
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined || value === null) continue;
        const chunk = Buffer.isBuffer(value)
          ? value
          : (typeof value === 'string'
            ? Buffer.from(value, 'utf8')
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        total += chunk.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new HttpError(502, tooLargeMsg);
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return Buffer.concat(chunks, total);
  }
  let buf;
  if (!preferTextFallback && typeof res?.arrayBuffer === 'function') {
    buf = Buffer.from(await res.arrayBuffer());
  } else if (typeof res?.text === 'function') {
    buf = Buffer.from(await res.text(), 'utf8');
  } else if (typeof res?.arrayBuffer === 'function') {
    buf = Buffer.from(await res.arrayBuffer());
  } else if (typeof res?.json === 'function') {
    buf = Buffer.from(JSON.stringify(await res.json()), 'utf8');
  } else {
    buf = Buffer.alloc(0);
  }
  if (buf.length > maxBytes) {
    throw new HttpError(502, tooLargeMsg);
  }
  return buf;
}

/**
 * تنفيذ طلب HTTPS مثبّت على عنوان IP الموثَّق مسبقًا (يغلق فجوة DNS Rebinding TOCTOU نهائيًا + يمنع 3xx + يقيّد حجم الرد)
 */
async function pinnedHttpsRequest(urlStr, opts = {}, resolved = null) {
  let targetResolved = resolved;
  if ((!targetResolved || !targetResolved.address) && typeof opts.dnsLookup === 'function') {
    targetResolved = await resolveAndVerifyPublicAddress(urlStr, opts.label || 'رابط الـ API', { lookupFn: opts.dnsLookup });
  }
  const u = new URL(urlStr);
  const timeoutMs = opts.timeoutMs || REQUEST_TIMEOUT_MS;
  const maxBytes = opts.maxBytes || MAX_JSON_RESPONSE_BYTES;
  const headers = { ...(opts.headers || {}) };
  let bodyBuf = null;
  if (opts.body !== undefined && opts.body !== null) {
    bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), 'utf8');
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.length);
    }
  }

  return new Promise((resolve, reject) => {
    const cleanHost = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    const reqOpts = {
      protocol: u.protocol,
      hostname: cleanHost,
      port: u.port ? Number(u.port) : 443,
      path: `${u.pathname}${u.search}`,
      method: opts.method || 'GET',
      headers,
      ...(net.isIP(cleanHost) ? {} : { servername: cleanHost }),
      rejectUnauthorized: true
    };
    if (targetResolved && targetResolved.address) {
      reqOpts.lookup = (_host, lookupOpts, cb) => {
        const callback = typeof lookupOpts === 'function' ? lookupOpts : cb;
        const all = typeof lookupOpts === 'object' && lookupOpts && lookupOpts.all;
        if (all) return callback(null, [{ address: targetResolved.address, family: targetResolved.family || 4 }]);
        return callback(null, targetResolved.address, targetResolved.family || 4);
      };
    }

    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const req = https.request(reqOpts, (res) => {
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400) {
        res.resume();
        return done(reject, new HttpError(400, 'تم رفض إعادة التوجيه التلقائية لأسباب أمنية (حماية SSRF)'));
      }
      const contentLen = Number(res.headers?.['content-length']);
      if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        req.destroy();
        return done(reject, new HttpError(502, 'تجاوز حجم استجابة سيرفر المنصة الحد الآمن المسموح به'));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          return done(reject, new HttpError(502, 'تجاوز حجم استجابة سيرفر المنصة الحد الآمن المسموح به'));
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        done(resolve, {
          ok: status >= 200 && status < 300,
          status,
          buffer: Buffer.concat(chunks),
          headers: res.headers || {}
        });
      });
      res.on('error', (err) => done(reject, err));
    });

    const timer = setTimeout(() => {
      const err = new Error('Timeout');
      err.name = 'AbortError';
      req.destroy(err);
      done(reject, err);
    }, timeoutMs);

    req.on('error', (err) => done(reject, err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

const CONNECTOR_ALLOWED_DOMAINS = Object.freeze({
  n: Object.freeze(['noon.partners', 'noon.com']),
  j: Object.freeze(['jumia.com', 'jumia.com.eg'])
});

function matchesAllowedDomain(hostname, allowedDomains) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function normalizeBaseForCompare(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    return new URL(s).toString().replace(/\/+$/, '');
  } catch {
    return s.toLowerCase();
  }
}

/**
 * فحص رابط البوابة (baseUrl): يطبّق حماية SSRF وفي بيئة الإنتاج المشدّدة يفرض المنفذ 443 وقائمة نطاقات المزوّد المعتمدة
 */
function validateConnectorBaseUrl(rawUrl, label = 'رابط الـ API', opts = {}) {
  const normalized = assertSafeExternalUrl(rawUrl, label);
  if (!normalized) return '';
  const enforcedProd = Boolean(opts?.enforcedProd ?? opts?.cfg?.enforcedProd);
  const allowCustom = Boolean(opts?.allowCustomConnectorBaseUrl ?? opts?.cfg?.allowCustomConnectorBaseUrl)
    || process.env.ALLOW_CUSTOM_CONNECTOR_BASE_URL === '1';
  if (enforcedProd && !allowCustom) {
    const u = new URL(normalized);
    if (u.port && u.port !== '443') {
      throw bad(`${label}: يُسمح بالمنفذ القياسي 443 فقط لروابط HTTPS في بيئة الإنتاج`);
    }
    const allowedDomains = opts?.allowedDomains;
    if (Array.isArray(allowedDomains) && allowedDomains.length && !matchesAllowedDomain(u.hostname, allowedDomains)) {
      throw bad(`${label}: نطاق الرابط غير مدرج ضمن النطاقات الرسمية المعتمدة (${allowedDomains.map((d) => `*.${d}`).join('، ')})`);
    }
  }
  return normalized;
}

function maskSecret(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `••••${s.slice(-4)}`;
}

function maskCredentials(platform, rawCreds = {}) {
  const schema = PLATFORM_SCHEMAS[platform];
  if (!schema) return {};
  const out = {};
  for (const f of schema.fields) {
    const val = String(rawCreds[f.name] ?? '').trim();
    if (f.secret) {
      out[f.name] = { configured: Boolean(val), masked: maskSecret(val) };
    } else {
      out[f.name] = val || f.defaultValue || '';
    }
  }
  return out;
}

function validateAndMergeCredentials(platform, inputCreds = {}, existingCreds = {}, opts = {}) {
  const schema = PLATFORM_SCHEMAS[platform];
  if (!schema) throw bad('منصة غير مدعومة');
  if (!inputCreds || typeof inputCreds !== 'object' || Array.isArray(inputCreds)) {
    throw bad('بيانات الربط غير صالحة');
  }
  const existing = existingCreds && typeof existingCreds === 'object' ? existingCreds : {};

  // دعم لصق ملف JSON الخاص بحساب الخدمة في نون مباشرة داخل حقل privateKey
  const normalizedInput = { ...inputCreds };
  if (platform === 'n' && typeof normalizedInput.privateKey === 'string' && normalizedInput.privateKey.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(normalizedInput.privateKey.trim());
      if (parsed && typeof parsed === 'object') {
        if (parsed.private_key || parsed.privateKey) normalizedInput.privateKey = String(parsed.private_key || parsed.privateKey);
        if (!normalizedInput.keyId && (parsed.key_id || parsed.keyId)) normalizedInput.keyId = String(parsed.key_id || parsed.keyId);
        if (!normalizedInput.projectCode && (parsed.project_code || parsed.projectCode)) normalizedInput.projectCode = String(parsed.project_code || parsed.projectCode);
      }
    } catch { /* نتركها كما هي */ }
  }

  const allowedDomains = CONNECTOR_ALLOWED_DOMAINS[platform] || null;
  const baseField = schema.fields.find((f) => f.name === 'baseUrl');
  const prevBase = normalizeBaseForCompare(existing.baseUrl);
  let nextBase = '';
  if (baseField) {
    const rawNextBase = normalizedInput.baseUrl !== undefined && normalizedInput.baseUrl !== null
      ? String(normalizedInput.baseUrl).trim()
      : '';
    const candidateBase = rawNextBase || baseField.defaultValue || '';
    if (candidateBase.length > 8000) {
      throw bad(`${baseField.label}: القيمة طويلة جدًا`);
    }
    nextBase = candidateBase
      ? normalizeBaseForCompare(validateConnectorBaseUrl(candidateBase, baseField.label, { allowedDomains, ...opts }))
      : '';
  }
  const knownDefaultBases = new Set(
    [schema.defaultBaseUrl, schema.sandboxBaseUrl, baseField?.defaultValue]
      .map(normalizeBaseForCompare)
      .filter(Boolean)
  );
  const hasExistingSecret = schema.fields.some((f) => f.secret && String(existing[f.name] || '').trim());
  const baseUrlChanged = Boolean(
    baseField &&
    hasExistingSecret &&
    ((prevBase && nextBase !== prevBase) || (!prevBase && nextBase && !knownDefaultBases.has(nextBase)))
  );

  const serverAmzClientId = platform === 'a' ? String(opts?.cfg?.amazonClientId || '').trim() : '';
  const serverAmzClientSecret = platform === 'a' ? String(opts?.cfg?.amazonClientSecret || '').trim() : '';
  const effectiveAmzClientId = String(normalizedInput.clientId ?? existing.clientId ?? '').trim();
  const hasServerAmzFallback = (fieldName) => (
    platform === 'a' && Boolean(serverAmzClientId && serverAmzClientSecret) && (
      (fieldName === 'clientId' && !effectiveAmzClientId) ||
      (fieldName === 'clientSecret' && (!effectiveAmzClientId || effectiveAmzClientId === serverAmzClientId))
    )
  );

  const merged = {};
  for (const f of schema.fields) {
    let val = normalizedInput[f.name] !== undefined && normalizedInput[f.name] !== null
      ? String(normalizedInput[f.name]).trim()
      : '';
    if (f.secret) {
      if (baseUrlChanged) {
        if (!val && f.required && existing[f.name]) {
          throw new HttpError(400, `لا يمكن إعادة استخدام "${f.label}" المحفوظ عند تغيير رابط الـ API؛ يرجى إعادة إدخال مفاتيح المصادقة صراحةً.`);
        }
      } else if (!val && existing[f.name]) {
        val = String(existing[f.name]).trim();
      }
    }
    if (!val && f.defaultValue) {
      val = f.defaultValue;
    }
    if (val.length > 8000) {
      throw bad(`${f.label}: القيمة طويلة جدًا`);
    }
    if (f.isUrl && val) {
      val = validateConnectorBaseUrl(val, f.label, { allowedDomains, ...opts });
    }
    if (f.required && !val && !hasServerAmzFallback(f.name)) {
      throw bad(`حقل "${f.label}" مطلوب لإتمام الربط مع ${schema.name}`);
    }
    merged[f.name] = val;
  }
  return merged;
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return '';
}

/** استخراج أزواج الكوكيز (name=value) من ترويسات Set-Cookie (ضروري لجلسة Noon Partners API) */
function getSetCookies(headers) {
  if (!headers) return [];
  let rawList = [];
  if (typeof headers.getSetCookie === 'function') {
    rawList = headers.getSetCookie();
  } else {
    const raw = getHeader(headers, 'set-cookie');
    if (raw) {
      // فصل آمن يتجنب الفواصل داخل تواريخ Expires=Thu, 01 Jan ...
      rawList = raw.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/);
    }
  }
  const pairs = [];
  const seen = new Map();
  for (const item of rawList) {
    const firstPart = String(item || '').split(';')[0].trim();
    const eq = firstPart.indexOf('=');
    if (eq > 0) {
      const k = firstPart.slice(0, eq).trim();
      const v = firstPart.slice(eq + 1).trim();
      if (k) seen.set(k, `${k}=${v}`);
    }
  }
  for (const v of seen.values()) pairs.push(v);
  return pairs;
}

/**
 * استدعاء JSON آمن مع حماية SSRF + DNS Pinning (منع DNS Rebinding TOCTOU) ومنع إعادة التوجيه وحد أقصى لحجم الرد
 */
async function callJson(fetchFn, url, opts = {}) {
  const label = opts.label || fetchFn?.[GUARDED_META]?.label || 'رابط الـ API';
  assertSafeExternalUrl(url, label);
  const useNativePinned = isNativeFetchFn(fetchFn);
  const effectiveLookup = getFetchDnsLookup(fetchFn, opts.dnsLookup);
  const underlyingFetch = getRawFetchFn(fetchFn);
  let resolved = null;
  if (effectiveLookup || opts.verifyDns === true || useNativePinned) {
    resolved = await resolveAndVerifyPublicAddress(url, label, { lookupFn: effectiveLookup });
  }

  const maxBytes = opts.maxBytes || MAX_JSON_RESPONSE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || REQUEST_TIMEOUT_MS);
  try {
    let ok, status, textBody, headers;
    if (useNativePinned && resolved && resolved.address) {
      const res = await pinnedHttpsRequest(url, { ...opts, dnsLookup: effectiveLookup, label, maxBytes }, resolved);
      ok = res.ok;
      status = res.status;
      textBody = res.buffer.toString('utf8');
      headers = res.headers;
    } else {
      const res = await underlyingFetch(url, {
        method: opts.method || 'GET',
        headers: opts.headers || {},
        body: opts.body,
        redirect: 'error',
        signal: controller.signal
      });
      if (res && Number(res.status) >= 300 && Number(res.status) < 400) {
        throw new HttpError(400, 'تم رفض إعادة التوجيه التلقائية لأسباب أمنية (حماية SSRF)');
      }
      const buf = await readResponseBuffer(res, maxBytes, 'تجاوز حجم استجابة سيرفر المنصة الحد الآمن المسموح به', { preferTextFallback: true });
      textBody = buf.toString('utf8');
      ok = Boolean(res.ok);
      status = Number(res.status || 0);
      headers = res.headers || {};
    }
    let data = null;
    try { data = textBody ? JSON.parse(textBody) : {}; } catch { data = { raw: textBody.slice(0, 300) }; }
    return { ok, status, data, headers };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err && err.name === 'AbortError') {
      throw new HttpError(504, 'انتهت مهلة الاتصال بسيرفر المنصة (12 ثانية). تأكد من صحة رابط API والإنترنت.');
    }
    if (err && /redirect/i.test(String(err.message || err.cause?.message || ''))) {
      throw new HttpError(400, 'تم رفض إعادة التوجيه التلقائية لأسباب أمنية (حماية SSRF)');
    }
    throw new HttpError(502, `تعذّر الوصول إلى سيرفر المنصة: ${err?.message || 'خطأ في الشبكة'}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * تنزيل مستند نصي/مضغوط (مثل تقارير Amazon SP-API TSV/GZIP) مع حماية SSRF/DNS Pinning وحد حجم ضد قنابل الضغط (Gzip Bomb)
 */
async function callRaw(fetchFn, url, opts = {}) {
  const label = opts.label || fetchFn?.[GUARDED_META]?.label || 'رابط المستند';
  assertSafeExternalUrl(url, label);
  const useNativePinned = isNativeFetchFn(fetchFn);
  const effectiveLookup = getFetchDnsLookup(fetchFn, opts.dnsLookup);
  const underlyingFetch = getRawFetchFn(fetchFn);
  let resolved = null;
  if (effectiveLookup || opts.verifyDns === true || useNativePinned) {
    resolved = await resolveAndVerifyPublicAddress(url, label, { lookupFn: effectiveLookup });
  }
  const maxRawBytes = opts.maxBytes || MAX_RAW_DOWNLOAD_BYTES;
  const maxGunzipBytes = opts.maxOutputLength || MAX_GUNZIP_OUTPUT_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || REQUEST_TIMEOUT_MS);
  try {
    let ok, status, buf, headers;
    if (useNativePinned && resolved && resolved.address) {
      const res = await pinnedHttpsRequest(url, { ...opts, dnsLookup: effectiveLookup, label, maxBytes: maxRawBytes }, resolved);
      ok = res.ok;
      status = res.status;
      buf = res.buffer;
      headers = res.headers;
    } else {
      const res = await underlyingFetch(url, {
        method: opts.method || 'GET',
        headers: opts.headers || {},
        redirect: 'error',
        signal: controller.signal
      });
      if (res && Number(res.status) >= 300 && Number(res.status) < 400) {
        throw new HttpError(400, 'تم رفض إعادة التوجيه التلقائية لأسباب أمنية (حماية SSRF)');
      }
      buf = await readResponseBuffer(res, maxRawBytes, 'تجاوز حجم ملف التقرير الحد الآمن المسموح به');
      ok = Boolean(res.ok);
      status = Number(res.status || 0);
      headers = res.headers || {};
    }
    const isGzip = String(opts.compressionAlgorithm || '').toUpperCase() === 'GZIP'
      || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b);
    let plainBuf = buf;
    if (isGzip && buf.length >= 2) {
      try {
        plainBuf = zlib.gunzipSync(buf, { maxOutputLength: maxGunzipBytes });
      } catch (zErr) {
        if (zErr && zErr.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new HttpError(502, 'تم رفض ملف مضغوط يتجاوز الحد الآمن بعد فك الضغط (حماية ضد Gzip Bomb)');
        }
        throw zErr;
      }
    }
    return { ok, status, text: plainBuf.toString('utf8'), headers };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err && err.name === 'AbortError') throw new HttpError(504, 'انتهت مهلة تحميل التقرير من سيرفر المنصة');
    throw new HttpError(502, `تعذّر تحميل مستند التقرير: ${err?.message || 'خطأ شبكة'}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * إعادة المحاولة الذكية (Exponential Backoff + Jitter) لتعامل سليم مع 429 / QuotaExceeded / 5xx
 * يحترم ترويسة Retry-After و x-amzn-RateLimit-Limit عند توفرها.
 */
async function callWithRetry(fn, { maxRetries = 5, baseDelayMs = 60, maxRetryAfterMs = 30_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let lastRes = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fn(attempt);
    lastRes = res;
    const isQuota = res && res.data && (
      res.data.code === 'QuotaExceeded'
      || (Array.isArray(res.data.errors) && res.data.errors.some((e) => e && /QuotaExceeded/i.test(String(e.code || e.message || ''))))
    );
    const retryable = res && (res.status === 429 || res.status >= 500 || isQuota);
    if (!retryable || attempt === maxRetries) return res;

    let delayMs = baseDelayMs * (2 ** attempt) + Math.floor(Math.random() * baseDelayMs);
    const rawRetryAfter = getHeader(res.headers, 'retry-after').trim();
    const retryAfter = rawRetryAfter ? Number(rawRetryAfter) : NaN;
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      delayMs = Math.min(maxRetryAfterMs, Math.max(delayMs, Math.round(retryAfter * 1000)));
    } else if (rawRetryAfter && Number.isNaN(retryAfter)) {
      const retryDateMs = Date.parse(rawRetryAfter);
      if (Number.isFinite(retryDateMs) && retryDateMs > Date.now()) {
        delayMs = Math.min(maxRetryAfterMs, Math.max(delayMs, retryDateMs - Date.now()));
      }
    } else {
      const rateLimit = Number(getHeader(res.headers, 'x-amzn-ratelimit-limit'));
      if (Number.isFinite(rateLimit) && rateLimit > 0 && rateLimit < 1) {
        delayMs = Math.min(maxRetryAfterMs, Math.max(delayMs, Math.round(1000 / rateLimit)));
      }
    }
    await sleep(delayMs);
  }
  return lastRes;
}

function base64Url(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function buildNoonJwt(keyId, privateKey) {
  const keyStr = String(privateKey || '').trim();
  const isPem = keyStr.includes('BEGIN');
  const header = base64Url(JSON.stringify({ alg: isPem ? 'RS256' : 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64Url(JSON.stringify({ sub: keyId, iat: now, exp: now + 300, jti: crypto.randomUUID() }));
  const signingInput = `${header}.${payload}`;
  if (isPem) {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    const sig = signer.sign(keyStr, 'base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    return `${signingInput}.${sig}`;
  }
  const sig = crypto.createHmac('sha256', keyStr).update(signingInput).digest('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${signingInput}.${sig}`;
}

function apiErrorDetail(res) {
  const d = res?.data;
  if (!d) return `HTTP ${res?.status || 'ERR'}`;
  if (typeof d === 'string') return d.slice(0, 180);
  const msg = d.error_description || d.message || d.error || (Array.isArray(d.errors) && (d.errors[0]?.message || d.errors[0])) || d.raw || '';
  return `HTTP ${res.status}${msg ? ` — ${String(msg).slice(0, 160)}` : ''}`;
}

function connectorHttpError(platformLabel, res, actionLabel = 'الاتصال') {
  const status = Number(res?.status || 0);
  if (status === 401 || status === 403) {
    const err = new HttpError(400, `مفاتيح API أو الصلاحيات غير صحيحة لـ ${platformLabel} (HTTP ${status}). تحقق من البيانات أو بيئة التشغيل (إنتاج/تجربة).`);
    err.authFailure = true;
    err.upstreamStatus = status;
    return err;
  }
  if (status === 404) {
    return new HttpError(400, `رابط أو بيئة ${platformLabel} غير مطابقة (HTTP 404). تأكد من اختيار بيئة التشغيل الصحيحة.`);
  }
  if (status === 429) {
    return new HttpError(429, `تم تجاوز حد الطلبات المسموح به لدى ${platformLabel} (HTTP 429). حاول بعد قليل.`);
  }
  return new HttpError(400, `فشل ${actionLabel} مع ${platformLabel}: ${apiErrorDetail(res)}`);
}

/* ==========================================================================
   الموصّلات الحقيقية للمنصات الخمس (Amazon · Noon · Jumia · Trendyol · Kenzz)
   ========================================================================== */

const defaultJumiaRefreshLocks = new Map();

const ADAPTERS = {
  /**
   * 1. Amazon Egypt — Selling Partner API (SP-API EU)
   * Docs: https://developer-docs.amazon.com/sp-api/docs
   * Auth: LWA OAuth2 refresh_token exchange -> x-amz-access-token header
   * Catalog: Reports API (GET_MERCHANT_LISTINGS_ALL_DATA for FBA+FBM real prices) + FBA Inventory Summaries + Listings fallback
   * Orders: Orders v0 (with 5m overlap + NextToken pagination + OrderItems real unit prices)
   */
  a: {
    async getAccessToken(creds, fetchFn, ctx = {}) {
      const rawCid = String(creds.clientId || '').trim();
      const serverCid = String(ctx.amazonClientId || '').trim();
      const serverCsec = String(ctx.amazonClientSecret || '').trim();
      const clientId = rawCid || serverCid;
      const clientSecret = String(creds.clientSecret || '').trim()
        || ((!rawCid || !serverCid || rawCid === serverCid) ? serverCsec : '');
      const cacheKey = `amz:${ctx.userId || 0}:${creds.sellerId || ''}:${clientId}`;
      const cached = ctx.tokenCache && ctx.tokenCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() + 60_000) {
        return cached.token;
      }
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: creds.refreshToken,
        client_id: clientId,
        client_secret: clientSecret
      });
      const res = await callWithRetry(() => callJson(fetchFn, 'https://api.amazon.com/auth/o2/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      }), ctx.retryOpts);
      if (!res.ok || !res.data?.access_token) {
        throw connectorHttpError('Amazon LWA', res, 'مصادقة');
      }
      const ttlSec = Math.max(120, Number(res.data.expires_in) || 3600);
      if (ctx.tokenCache) {
        ctx.tokenCache.set(cacheKey, { token: res.data.access_token, expiresAt: Date.now() + ttlSec * 1000 });
      }
      return res.data.access_token;
    },

    async getRestrictedDataToken(base, accessToken, fetchFn, ctx = {}) {
      const res = await callWithRetry(() => callJson(fetchFn, `${base}/tokens/2021-03-01/restrictedDataToken`, {
        method: 'POST',
        headers: { 'x-amz-access-token': accessToken, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          restrictedResources: [
            { method: 'GET', path: '/orders/v0/orders', dataElements: ['buyerInfo', 'shippingAddress'] }
          ]
        })
      }), ctx.retryOpts);
      if (res.ok && res.data?.restrictedDataToken) return res.data.restrictedDataToken;
      return accessToken;
    },

    mapOrderStatus(o) {
      const easyStatus = String(o.EasyShipShipmentStatus || '');
      if (easyStatus) {
        const mapped = normalizeMarketplaceStatus(easyStatus);
        if (mapped !== 0) return mapped;
      }
      if (o.IsReturned || o.ReturnStatus) return 3;
      return normalizeMarketplaceStatus(o.OrderStatus);
    },

    /** سحب الكتالوج الكامل (FBA + FBM + الأسعار الحقيقية) عبر SP-API Reports API */
    async pullListingsReport(base, mpId, headers, fetchFn, ctx = {}) {
      try {
        const createRes = await callWithRetry(() => callJson(fetchFn, `${base}/reports/2021-06-30/reports`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            reportType: 'GET_MERCHANT_LISTINGS_ALL_DATA',
            marketplaceIds: [mpId]
          })
        }), { ...ctx.retryOpts, maxRetries: 1 });
        const reportId = createRes.ok ? createRes.data?.reportId : null;
        if (!reportId) return [];

        let documentId = createRes.data?.reportDocumentId || null;
        const sleep = ctx.retryOpts?.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
        const pollDelay = ctx.reportPollDelayMs ?? (ctx.retryOpts?.baseDelayMs ? Math.min(200, ctx.retryOpts.baseDelayMs) : 1200);
        for (let i = 0; i < 6 && !documentId; i++) {
          const stRes = await callJson(fetchFn, `${base}/reports/2021-06-30/reports/${encodeURIComponent(reportId)}`, { headers });
          if (!stRes.ok) break;
          const st = String(stRes.data?.processingStatus || '').toUpperCase();
          if (st === 'DONE' && stRes.data?.reportDocumentId) {
            documentId = stRes.data.reportDocumentId;
            break;
          }
          if (st === 'FATAL' || st === 'CANCELLED') break;
          await sleep(pollDelay);
        }
        if (!documentId) return [];

        const docRes = await callJson(fetchFn, `${base}/reports/2021-06-30/documents/${encodeURIComponent(documentId)}`, { headers });
        if (!docRes.ok || !docRes.data?.url) return [];
        const rawDoc = await callRaw(fetchFn, docRes.data.url, {
          compressionAlgorithm: docRes.data.compressionAlgorithm
        });
        if (!rawDoc.ok || !rawDoc.text) return [];

        const parsed = parseTsv(rawDoc.text);
        return parsed.map((row) => ({
          sku: String(row['seller-sku'] || row.sku || '').trim(),
          name: String(row['item-name'] || row.title || row['seller-sku'] || 'منتج أمازون').trim(),
          price: Number(row.price || 0) || 0,
          stock: Math.max(0, Number(row.quantity || 0) || 0),
          cat: /amazon/i.test(String(row['fulfillment-channel'] || '')) ? 'أمازون FBA' : 'أمازون مصر'
        })).filter((p) => p.sku);
      } catch {
        return [];
      }
    },

    async test(creds, env, fetchFn, ctx = {}) {
      const token = await this.getAccessToken(creds, fetchFn, ctx);
      const base = env === 'sandbox' ? PLATFORM_SCHEMAS.a.sandboxBaseUrl : PLATFORM_SCHEMAS.a.defaultBaseUrl;
      const res = await callWithRetry(() => callJson(fetchFn, `${base}/sellers/v1/marketplaceParticipations`, {
        headers: { 'x-amz-access-token': token, accept: 'application/json' }
      }), ctx.retryOpts);
      if (!res.ok) {
        throw connectorHttpError('Amazon SP-API', res, 'التحقق من حساب');
      }
      const list = Array.isArray(res.data?.payload) ? res.data.payload : [];
      return {
        ok: true,
        message: `تم الاتصال بنجاح بحساب أمازون (${creds.sellerId})${list.length ? ` — ${list.length} سوق نشط` : ''}.`,
        meta: { sellerId: creds.sellerId, marketplaces: list.length }
      };
    },

    async sync(creds, env, fetchFn, ctx = {}) {
      const token = await this.getAccessToken(creds, fetchFn, ctx);
      const base = env === 'sandbox' ? PLATFORM_SCHEMAS.a.sandboxBaseUrl : PLATFORM_SCHEMAS.a.defaultBaseUrl;
      const mpId = creds.marketplaceId || 'ARBP9OOSHTCHU';

      // طلب RDT للبيانات الشخصية فقط عند تفعيل AMAZON_PII_ENABLED=1
      let ordersToken = token;
      if (ctx.amazonPiiEnabled) {
        ordersToken = await this.getRestrictedDataToken(base, token, fetchFn, ctx);
      }

      const orderHeaders = { 'x-amz-access-token': ordersToken, accept: 'application/json' };
      const invHeaders = { 'x-amz-access-token': token, accept: 'application/json' };

      // المزامنة التراكمية مع هامش أمان ٥ دقائق لتفادي فقدان أي طلب عند الحدود الزمنية
      let timeParam;
      if (ctx.lastSyncAt && Number.isFinite(Date.parse(ctx.lastSyncAt))) {
        const safeSince = new Date(Math.max(0, Date.parse(ctx.lastSyncAt) - 5 * 60_000)).toISOString();
        timeParam = `LastUpdatedAfter=${encodeURIComponent(safeSince)}`;
      } else {
        timeParam = `CreatedAfter=${encodeURIComponent(new Date(Date.now() - 30 * 86400_000).toISOString())}`;
      }

      const rawOrders = [];
      let nextOrdersToken = null;
      for (let page = 0; page < 20; page++) {
        const ordersUrl = nextOrdersToken
          ? `${base}/orders/v0/orders?MarketplaceIds=${encodeURIComponent(mpId)}&NextToken=${encodeURIComponent(nextOrdersToken)}`
          : `${base}/orders/v0/orders?MarketplaceIds=${encodeURIComponent(mpId)}&${timeParam}`;
        const ordersRes = await callWithRetry(() => callJson(fetchFn, ordersUrl, { headers: orderHeaders }), ctx.retryOpts);
        if (!ordersRes.ok) {
          throw connectorHttpError('Amazon SP-API', ordersRes, 'سحب طلبات');
        }
        const batch = ordersRes.data?.payload?.Orders || ordersRes.data?.Orders || [];
        rawOrders.push(...batch);
        nextOrdersToken = ordersRes.data?.payload?.NextToken || ordersRes.data?.NextToken || null;
        if (!nextOrdersToken) break;
      }

      // 1) سحب الكتالوج الكامل (FBA + FBM + الأسعار الحقيقية) من Reports API
      const productBySku = new Map();
      const reportProducts = await this.pullListingsReport(base, mpId, invHeaders, fetchFn, ctx);
      for (const p of reportProducts) {
        productBySku.set(p.sku, p);
      }

      // 2) دمج كميات مخزون FBA اللحظية مع الحفاظ على الأسعار الفعلية من التقرير
      let nextInvToken = null;
      for (let page = 0; page < 20; page++) {
        const invUrl = nextInvToken
          ? `${base}/fba/inventory/v1/summaries?granularityType=Marketplace&granularityId=${encodeURIComponent(mpId)}&marketplaceIds=${encodeURIComponent(mpId)}&nextToken=${encodeURIComponent(nextInvToken)}`
          : `${base}/fba/inventory/v1/summaries?granularityType=Marketplace&granularityId=${encodeURIComponent(mpId)}&marketplaceIds=${encodeURIComponent(mpId)}`;
        const invRes = await callWithRetry(() => callJson(fetchFn, invUrl, { headers: invHeaders }), ctx.retryOpts).catch(() => ({ ok: false, data: {} }));
        if (!invRes.ok) break;
        const batch = invRes.data?.payload?.inventorySummaries || invRes.data?.inventorySummaries || [];
        for (const p of batch) {
          const sku = String(p.sellerSku || p.asin || '').trim();
          if (!sku) continue;
          const prev = productBySku.get(sku);
          const stock = Math.max(0, Number(p.inventoryDetails?.fulfillableQuantity ?? p.totalQuantity ?? 0) || 0);
          const price = Number(p.price || 0) || (prev ? prev.price : 0);
          productBySku.set(sku, {
            sku,
            name: String(p.productName || prev?.name || sku || 'منتج أمازون').trim(),
            price,
            stock,
            cat: prev?.cat || 'أمازون مصر'
          });
        }
        nextInvToken = invRes.data?.pagination?.nextToken || invRes.data?.payload?.nextToken || invRes.data?.nextToken || null;
        if (!nextInvToken) break;
      }

      // 3) محاولة جلب السعر الحقيقي عبر Listings Items API لأي منتج FBA بلا سعر (حد أقصى 15 منتجًا في المزامنة)
      let priceLookups = 0;
      for (const p of productBySku.values()) {
        if (p.price > 0 || priceLookups >= 15 || !creds.sellerId) continue;
        priceLookups++;
        try {
          const lRes = await callJson(
            fetchFn,
            `${base}/listings/2021-08-01/items/${encodeURIComponent(creds.sellerId)}/${encodeURIComponent(p.sku)}?marketplaceIds=${encodeURIComponent(mpId)}&includedData=summaries,offers`,
            { headers: invHeaders }
          );
          if (lRes.ok && lRes.data) {
            const offerPrice = Number(lRes.data.offers?.[0]?.price?.amount ?? lRes.data.summaries?.[0]?.price?.amount ?? 0);
            if (offerPrice > 0) p.price = round2(offerPrice);
          }
        } catch { /* اختياري */ }
      }

      const products = [...productBySku.values()];

      const orders = [];
      for (const o of rawOrders) {
        const externalRef = String(o.AmazonOrderId || '').trim();
        if (!externalRef) continue;
        let itemsText = `طلب أمازون #${externalRef}`;
        let orderItems = [];
        let itemsLineSum = 0;
        let shippingCharge = Number(o.ShippingPrice?.Amount || 0) || 0;
        try {
          const itRes = await callWithRetry(
            () => callJson(fetchFn, `${base}/orders/v0/orders/${encodeURIComponent(externalRef)}/orderItems`, { headers: invHeaders }),
            { ...ctx.retryOpts, maxRetries: 2 }
          );
          if (itRes.ok) {
            const list = itRes.data?.payload?.OrderItems || itRes.data?.OrderItems || [];
            if (list.length) {
              orderItems = list.map((it) => {
                const qty = Math.max(1, Number(it.QuantityOrdered || 1));
                const lineAmt = Number(it.ItemPrice?.Amount || 0);
                const unitPrice = qty > 0 && lineAmt > 0 ? round2(lineAmt / qty) : round2(lineAmt);
                itemsLineSum += lineAmt;
                shippingCharge += Number(it.ShippingPrice?.Amount || 0) || 0;
                return {
                  sku: String(it.SellerSKU || it.ASIN || '').trim(),
                  name: String(it.Title || it.SellerSKU || 'منتج أمازون').trim(),
                  qty,
                  price: unitPrice
                };
              });
              itemsText = orderItems.map((it) => `${it.name}${it.qty > 1 ? ` ×${it.qty}` : ''}`).join(' + ').slice(0, 240);
            }
          }
        } catch (_) {}

        const rawTotal = Number(o.OrderTotal?.Amount || 0);
        const total = rawTotal > 0 ? round2(rawTotal) : (itemsLineSum > 0 ? round2(itemsLineSum) : 0);
        const isFba = String(o.FulfillmentChannel || '').toUpperCase() === 'AFN';
        const courier = isFba
          ? 'أمازون FBA'
          : (o.EasyShipShipmentStatus ? 'أمازون EasyShip' : (String(o.ShipServiceLevel || '').includes('Bosta') ? 'بوسطة' : 'شحن التاجر (MFN)'));
        const status = this.mapOrderStatus(o);

        orders.push({
          externalRef,
          customer: String(o.BuyerInfo?.BuyerName || o.ShippingAddress?.Name || 'عميل أمازون').trim(),
          phone: String(o.ShippingAddress?.Phone || '').trim(),
          gov: String(o.ShippingAddress?.StateOrRegion || o.ShippingAddress?.City || 'القاهرة').trim(),
          address: String(o.ShippingAddress?.AddressLine1 || '').trim(),
          total: Math.max(0, total),
          pay: String(o.PaymentMethod || '').toUpperCase() === 'COD' ? 'عند الاستلام' : 'بطاقة بنكية',
          courier,
          fulfillmentChannel: String(o.FulfillmentChannel || (isFba ? 'AFN' : 'MFN')).toUpperCase(),
          shipFee: isFba ? 0 : round2(shippingCharge),
          status,
          returnReason: status === 3 ? String(o.EasyShipShipmentStatus || o.ReturnStatus || 'مرتجع أمازون') : '',
          items: itemsText,
          orderItems,
          createdAt: o.PurchaseDate || nowIso()
        });
      }

      return { products, orders };
    },

    async sendStockUpdate(creds, env, item, fetchFn, ctx = {}) {
      const sku = String(item?.sku || '').trim();
      const quantity = Math.max(0, Math.floor(Number(item?.quantity ?? 0) || 0));
      const token = await this.getAccessToken(creds, fetchFn, ctx);
      const base = env === 'sandbox' ? PLATFORM_SCHEMAS.a.sandboxBaseUrl : PLATFORM_SCHEMAS.a.defaultBaseUrl;
      const sellerId = item?.sellerId || creds.sellerId;
      const mpId = item?.marketplaceId || creds.marketplaceId || 'ARBP9OOSHTCHU';
      const url = `${base}/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}?marketplaceIds=${encodeURIComponent(mpId)}`;
      const send = () => callJson(fetchFn, url, {
        method: 'PATCH',
        headers: { 'x-amz-access-token': token, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          productType: 'PRODUCT',
          patches: [{
            op: 'replace',
            path: '/attributes/fulfillment_availability',
            value: [{ fulfillment_channel_code: 'DEFAULT', quantity }]
          }]
        })
      });
      return { sku, quantity, res: ctx.withRetry ? await callWithRetry(send, ctx.retryOpts) : await send() };
    },

    async pushStock(creds, env, sku, qty, fetchFn, ctx = {}) {
      const { res } = await this.sendStockUpdate(creds, env, { sku, quantity: qty }, fetchFn, { ...ctx, withRetry: true });
      if (!res.ok) throw connectorHttpError('Amazon SP-API', res, 'تحديث مخزون');
      return { ok: true, sku, qty };
    },

    async pushInventory(creds, env, item, fetchFn, ctx = {}) {
      const { sku, quantity, res } = await this.sendStockUpdate(creds, env, item, fetchFn, ctx);
      if (!res.ok) throw pushInventoryHttpError('Amazon SP-API', res, 'دفع المخزون');
      return { ok: true, sku, quantity };
    },

    async syncFinances(creds, env, sinceIso, fetchFn, ctx = {}) {
      const token = await this.getAccessToken(creds, fetchFn, ctx);
      const base = env === 'sandbox' ? PLATFORM_SCHEMAS.a.sandboxBaseUrl : PLATFORM_SCHEMAS.a.defaultBaseUrl;
      const headers = { 'x-amz-access-token': token, accept: 'application/json' };
      const postedAfter = sinceIso || new Date(Date.now() - 30 * 86400_000).toISOString();

      const mergedByOrder = new Map();
      const allServiceFees = [];
      let nextToken = null;
      for (let page = 0; page < 15; page++) {
        const url = nextToken
          ? `${base}/finances/v0/financialEvents?NextToken=${encodeURIComponent(nextToken)}`
          : `${base}/finances/v0/financialEvents?PostedAfter=${encodeURIComponent(postedAfter)}`;
        const res = await callWithRetry(() => callJson(fetchFn, url, { headers }), ctx.retryOpts);
        if (!res.ok) throw connectorHttpError('Amazon SP-API Finances', res, 'سحب التسويات المالية');
        const parsed = parseAmazonFinancialEvents(res.data);
        for (const entry of parsed.orders) {
          const prev = mergedByOrder.get(entry.externalRef);
          if (prev) {
            prev.feeLines.push(...entry.feeLines);
            prev.hasRefund = prev.hasRefund || entry.hasRefund;
          } else {
            mergedByOrder.set(entry.externalRef, entry);
          }
        }
        allServiceFees.push(...parsed.serviceFees);
        nextToken = parsed.nextToken;
        if (!nextToken) break;
      }

      return { orders: [...mergedByOrder.values()], serviceFees: allServiceFees };
    }
  },

  /**
   * 2. Noon Egypt — Noon Partners API
   * Docs: https://docs.noon.partners/
   * Auth: Signed JWT (RS256/HS256) login to /identity/public/v1/api/login -> Session Cookies (Set-Cookie) + User-Agent + X-Project
   */
  n: {
    async getAuthHeaders(creds, fetchFn, ctx = {}, { forceRefresh = false } = {}) {
      const base = validateConnectorBaseUrl(
        creds.baseUrl || PLATFORM_SCHEMAS.n.defaultBaseUrl,
        'رابط نون API',
        { allowedDomains: CONNECTOR_ALLOWED_DOMAINS.n, cfg: ctx.cfg }
      );
      const cacheKey = `noon:${ctx.userId || 0}:${creds.projectCode || ''}:${creds.keyId || ''}`;
      if (!forceRefresh && ctx.tokenCache) {
        const cached = ctx.tokenCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now() + 60_000) {
          return { base, headers: cached.headers };
        }
      }

      const token = buildNoonJwt(creds.keyId, creds.privateKey);
      const loginHeaders = {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'OrderFlow-NoonConnector/1.0',
        'x-project': creds.projectCode,
        'x-project-code': creds.projectCode
      };
      const loginRes = await callWithRetry(() => callJson(fetchFn, `${base}/identity/public/v1/api/login`, {
        method: 'POST',
        headers: loginHeaders,
        body: JSON.stringify({ token, default_project_code: creds.projectCode })
      }), ctx.retryOpts);
      if (!loginRes.ok) {
        throw connectorHttpError('Noon Partners', loginRes, 'مصادقة');
      }

      const cookies = getSetCookies(loginRes.headers);
      const sessionToken = loginRes.data?.token || loginRes.data?.access_token || '';
      const headers = {
        'user-agent': 'OrderFlow-NoonConnector/1.0',
        'x-project': creds.projectCode,
        'x-project-code': creds.projectCode,
        'content-type': 'application/json',
        accept: 'application/json'
      };
      if (cookies.length) {
        headers.cookie = cookies.join('; ');
      }
      if (sessionToken) {
        headers.authorization = `Bearer ${sessionToken}`;
      } else if (!cookies.length) {
        headers.authorization = `Bearer ${token}`;
      }

      if (ctx.tokenCache) {
        ctx.tokenCache.set(cacheKey, { headers, expiresAt: Date.now() + 25 * 60_000 });
      }
      return { base, headers };
    },

    async test(creds, _env, fetchFn, ctx = {}) {
      await this.getAuthHeaders(creds, fetchFn, ctx, { forceRefresh: true });
      return {
        ok: true,
        message: `تم الاتصال بنجاح بحساب نون (${creds.projectCode}).`,
        meta: { projectCode: creds.projectCode }
      };
    },

    async sync(creds, _env, fetchFn, ctx = {}) {
      let auth = await this.getAuthHeaders(creds, fetchFn, ctx);

      const postAuthed = async (pathStr, payload) => {
        let res = await callWithRetry(
          () => callJson(fetchFn, `${auth.base}${pathStr}`, { method: 'POST', headers: auth.headers, body: JSON.stringify(payload) }),
          ctx.retryOpts
        );
        if (res.status === 401) {
          auth = await this.getAuthHeaders(creds, fetchFn, ctx, { forceRefresh: true });
          res = await callWithRetry(
            () => callJson(fetchFn, `${auth.base}${pathStr}`, { method: 'POST', headers: auth.headers, body: JSON.stringify(payload) }),
            ctx.retryOpts
          );
        }
        return res;
      };

      const rawOrders = [];
      let ordersOk = false;
      let lastOrdersRes = null;
      let orderCursor = null;
      for (let page = 1; page <= 20; page++) {
        const body = { limit: 50, page, country_code: 'eg', ...(orderCursor ? { cursor: orderCursor } : {}) };
        const res = await postAuthed('/fbpi/v1/orders/search', body).catch((e) => ({ ok: false, status: e.status || 502, data: { message: e.message } }));
        lastOrdersRes = res;
        if (!res.ok) break;
        ordersOk = true;
        const batch = res.data?.orders || res.data?.items || res.data?.data || [];
        if (!Array.isArray(batch) || !batch.length) break;
        rawOrders.push(...batch);
        orderCursor = res.data?.next_cursor || res.data?.nextCursor || null;
        const hasMore = Boolean(orderCursor || res.data?.has_more || (res.data?.total_pages && page < Number(res.data.total_pages)));
        if (!hasMore) break;
      }

      const rawProducts = [];
      let stockOk = false;
      let stockCursor = null;
      for (let page = 1; page <= 20; page++) {
        const body = { limit: 50, page, country_code: 'eg', ...(stockCursor ? { cursor: stockCursor } : {}) };
        const res = await postAuthed('/stock/v1/stock-list', body).catch(() => ({ ok: false, data: {} }));
        if (!res.ok) break;
        stockOk = true;
        const batch = res.data?.items || res.data?.data || res.data?.stocks || [];
        if (!Array.isArray(batch) || !batch.length) break;
        rawProducts.push(...batch);
        stockCursor = res.data?.next_cursor || res.data?.nextCursor || null;
        const hasMore = Boolean(stockCursor || res.data?.has_more || (res.data?.total_pages && page < Number(res.data.total_pages)));
        if (!hasMore) break;
      }

      if (!ordersOk && !stockOk) {
        throw connectorHttpError('Noon Partners', lastOrdersRes || { status: 400 }, 'سحب بيانات');
      }

      const products = rawProducts.map((p) => ({
        sku: String(p.partner_sku || p.sku || '').trim(),
        name: String(p.title || p.name || p.partner_sku || 'منتج نون').trim(),
        price: Number(p.sale_price ?? p.offer_price ?? p.price ?? 0) || 0,
        cost: Number(p.cost || 0) || 0,
        stock: Math.max(0, Number(p.quantity ?? p.stock_net ?? p.stock_gross ?? p.stock ?? 0) || 0),
        cat: String(p.category || 'نون مصر')
      })).filter((p) => p.sku);

      const orders = rawOrders.map((o) => {
        const rawItems = Array.isArray(o.items) ? o.items : (Array.isArray(o.order_items) ? o.order_items : []);
        const orderItems = rawItems.map((it) => ({
          sku: String(it.partner_sku || it.sku || '').trim(),
          name: String(it.title || it.name || it.partner_sku || 'منتج نون').trim(),
          qty: Math.max(1, Number(it.quantity ?? it.qty ?? 1)),
          price: Number(it.unit_price ?? it.price ?? 0) || 0
        }));
        const status = normalizeMarketplaceStatus(o.status || o.order_status);
        const itemsText = orderItems.length
          ? orderItems.map((it) => `${it.name}${it.qty > 1 ? ` ×${it.qty}` : ''}`).join(' + ').slice(0, 240)
          : `طلب نون #${o.fbpi_order_nr || o.order_nr || o.id || ''}`;
        const itemsSum = orderItems.reduce((s, it) => s + it.price * it.qty, 0);
        const total = Number(o.total_amount ?? o.total ?? o.price ?? 0) || itemsSum;
        return {
          externalRef: String(o.fbpi_order_nr || o.order_nr || o.id || '').trim(),
          customer: String(o.customer_name || o.customer?.name || 'عميل نون').trim(),
          phone: String(o.customer_phone || o.customer?.phone || o.phone || '').trim(),
          gov: String(o.city || o.governorate || 'القاهرة').trim(),
          address: String(o.address || o.shipping_address || '').trim(),
          total: round2(Math.max(0, total)),
          pay: /cod|cash/i.test(String(o.payment_method || '')) ? 'عند الاستلام' : 'بطاقة بنكية',
          courier: String(o.courier || (String(o.fulfillment_type || '').toUpperCase() === 'FBN' ? 'نون Express' : 'نون FBPI')),
          fulfillmentChannel: /fbn|express/i.test(String(o.fulfillment_type || o.fulfillment_channel || '')) ? 'FBN' : 'FBP',
          shipFee: round2(Number(o.shipping_fee ?? o.ship_fee ?? 0) || 0),
          awbNumber: String(o.awb_number || o.tracking_number || '').trim(),
          status,
          returnReason: status === 3 ? String(o.return_reason || 'مرتجع نون') : '',
          items: itemsText,
          orderItems,
          createdAt: o.created_at || o.order_date || nowIso()
        };
      }).filter((o) => o.externalRef);

      return { products, orders };
    },

    async sendStockUpdate(creds, _env, item, fetchFn, ctx = {}) {
      const sku = String(item?.sku || '').trim();
      const quantity = Math.max(0, Math.floor(Number(item?.quantity ?? 0) || 0));
      const { base, headers } = await this.getAuthHeaders(creds, fetchFn, ctx);
      const send = () => callJson(fetchFn, `${base}/partner/v1/inventory`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ partner_sku: sku, quantity })
      });
      return { sku, quantity, res: ctx.withRetry ? await callWithRetry(send, ctx.retryOpts) : await send() };
    },

    async pushStock(creds, env, sku, qty, fetchFn, ctx = {}) {
      const { res } = await this.sendStockUpdate(creds, env, { sku, quantity: qty }, fetchFn, { ...ctx, withRetry: true });
      if (!res.ok) throw connectorHttpError('Noon Partners', res, 'تحديث مخزون');
      return { ok: true, sku, qty };
    },

    async pushInventory(creds, env, item, fetchFn, ctx = {}) {
      const { sku, quantity, res } = await this.sendStockUpdate(creds, env, item, fetchFn, ctx);
      if (!res.ok) throw pushInventoryHttpError('Noon Partners', res, 'دفع المخزون');
      return { ok: true, sku, quantity };
    }
  },

  /**
   * 3. Jumia Egypt — Jumia Vendor Center API (GPM + GOP)
   * Docs: https://vendorcenter.jumia.com/api-docs/
   * Auth: OAuth2 Self-Authorization Refresh Token (/token) -> rotates refresh_token on EVERY call!
   * Catalog: /catalog/products (paginated + variations[]) + /catalog/stock
   * Orders: /orders (paginated) + /orders/items?orderId=...
   */
  j: {
    async getAuthHeaders(creds, env, fetchFn, ctx = {}) {
      const base = validateConnectorBaseUrl(
        creds.baseUrl || (env === 'sandbox' ? PLATFORM_SCHEMAS.j.sandboxBaseUrl : PLATFORM_SCHEMAS.j.defaultBaseUrl),
        'رابط جوميا API',
        { allowedDomains: CONNECTOR_ALLOWED_DOMAINS.j, cfg: ctx.cfg }
      );
      const cacheKey = `jumia:${ctx.userId || 0}:${creds.clientId || ''}:${env}`;
      const buildHeaders = (accessToken) => {
        const headers = { authorization: `Bearer ${accessToken}`, accept: 'application/json' };
        if (creds.shopId) headers['x-shop-id'] = creds.shopId;
        return { base, headers };
      };
      const cached = ctx.tokenCache && ctx.tokenCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() + 60_000) {
        if (cached.refreshToken) creds.apiKey = cached.refreshToken;
        return buildHeaders(cached.token);
      }

      const refreshLocks = ctx.refreshLocks instanceof Map ? ctx.refreshLocks : defaultJumiaRefreshLocks;
      let inflight = refreshLocks.get(cacheKey);
      if (!inflight) {
        inflight = (async () => {
          const form = new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: creds.clientId,
            refresh_token: creds.apiKey
          });
          const tokRes = await callWithRetry(() => callJson(fetchFn, `${base}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
            body: form.toString()
          }), ctx.retryOpts);

          if (!tokRes.ok || !tokRes.data?.access_token) {
            throw connectorHttpError('Jumia Vendor Center OAuth', tokRes, 'مصادقة');
          }

          // تدوير وحفظ الـ Refresh Token الجديد فورًا (إلزامي في Jumia Self-Authorization)
          const rotatedRefresh = String(tokRes.data.refresh_token || '').trim();
          if (rotatedRefresh && rotatedRefresh !== creds.apiKey) {
            creds.apiKey = rotatedRefresh;
            if (typeof ctx.onCredentialsUpdated === 'function') {
              await ctx.onCredentialsUpdated({ ...creds, apiKey: rotatedRefresh });
            }
          }

          const accessToken = tokRes.data.access_token;
          const ttlSec = Math.max(120, Number(tokRes.data.expires_in) || 1800);
          const entry = {
            token: accessToken,
            expiresAt: Date.now() + ttlSec * 1000,
            refreshToken: rotatedRefresh || creds.apiKey
          };
          if (ctx.tokenCache) {
            ctx.tokenCache.set(cacheKey, entry);
          }
          return entry;
        })().finally(() => {
          if (refreshLocks.get(cacheKey) === inflight) {
            refreshLocks.delete(cacheKey);
          }
        });
        refreshLocks.set(cacheKey, inflight);
      }

      const entry = await inflight;
      if (entry.refreshToken) creds.apiKey = entry.refreshToken;
      return buildHeaders(entry.token);
    },

    async test(creds, env, fetchFn, ctx = {}) {
      const { base, headers } = await this.getAuthHeaders(creds, env, fetchFn, ctx);
      const res = await callWithRetry(() => callJson(fetchFn, `${base}/shops`, { headers }), ctx.retryOpts);
      if (!res.ok) {
        throw connectorHttpError('Jumia Vendor Center', res, 'التحقق من حساب');
      }
      const shops = Array.isArray(res.data?.shops) ? res.data.shops : (Array.isArray(res.data) ? res.data : []);
      const discoveredShopId = !creds.shopId && shops[0]?.id ? String(shops[0].id) : creds.shopId;
      if (!creds.shopId && discoveredShopId && typeof ctx.onCredentialsUpdated === 'function') {
        creds.shopId = discoveredShopId;
        await ctx.onCredentialsUpdated({ ...creds, shopId: discoveredShopId });
      }
      return {
        ok: true,
        message: `تم الاتصال بنجاح بحساب جوميا${discoveredShopId ? ` (${discoveredShopId})` : ''}${shops.length ? ` — ${shops.length} متجر` : ''}.`,
        meta: { shopId: discoveredShopId || '', shops: shops.length }
      };
    },

    async sync(creds, env, fetchFn, ctx = {}) {
      const { base, headers } = await this.getAuthHeaders(creds, env, fetchFn, ctx);
      const shopParam = creds.shopId ? `&shopId=${encodeURIComponent(creds.shopId)}` : '';

      // 1) سحب الطلبات مع Pagination (nextToken)
      const rawOrders = [];
      let nextOrderToken = null;
      let firstOrdersOk = false;
      let lastOrdersRes = null;
      for (let page = 0; page < 20; page++) {
        const url = nextOrderToken
          ? `${base}/orders?size=50${shopParam}&token=${encodeURIComponent(nextOrderToken)}`
          : `${base}/orders?size=50${shopParam}`;
        const ordersRes = await callWithRetry(() => callJson(fetchFn, url, { headers }), ctx.retryOpts);
        lastOrdersRes = ordersRes;
        if (!ordersRes.ok) break;
        firstOrdersOk = true;
        const batch = ordersRes.data?.orders || ordersRes.data?.items || [];
        if (Array.isArray(batch)) rawOrders.push(...batch);
        nextOrderToken = ordersRes.data?.nextToken || null;
        if (!nextOrderToken) break;
      }

      // 2) سحب المنتجات مع Pagination (nextToken) ودعم variations[]
      const rawProducts = [];
      let nextProdToken = null;
      let prodOk = false;
      let lastProdRes = null;
      for (let page = 0; page < 20; page++) {
        const url = nextProdToken
          ? `${base}/catalog/products?size=50${shopParam}&token=${encodeURIComponent(nextProdToken)}`
          : `${base}/catalog/products?size=50${shopParam}`;
        const prodRes = await callWithRetry(() => callJson(fetchFn, url, { headers }), ctx.retryOpts).catch(() => ({ ok: false, data: {} }));
        lastProdRes = prodRes;
        if (!prodRes.ok) break;
        prodOk = true;
        const batch = prodRes.data?.products || prodRes.data?.items || [];
        if (Array.isArray(batch)) rawProducts.push(...batch);
        nextProdToken = prodRes.data?.nextToken || null;
        if (!nextProdToken) break;
      }

      if (!firstOrdersOk && !prodOk) {
        throw connectorHttpError('Jumia Vendor Center', lastOrdersRes || lastProdRes || { status: 400 }, 'سحب بيانات');
      }

      // 3) سحب المخزون المحدّث من /catalog/stock (اختياري/مدمج)
      const stockBySku = new Map();
      let nextStockToken = null;
      for (let page = 0; page < 20; page++) {
        const url = nextStockToken
          ? `${base}/catalog/stock?size=50${shopParam}&token=${encodeURIComponent(nextStockToken)}`
          : `${base}/catalog/stock?size=50${shopParam}`;
        const stRes = await callWithRetry(() => callJson(fetchFn, url, { headers }), { ...ctx.retryOpts, maxRetries: 1 }).catch(() => ({ ok: false, data: {} }));
        if (!stRes.ok) break;
        const list = stRes.data?.products || stRes.data?.stocks || stRes.data?.items || [];
        for (const s of list) {
          const sku = String(s.sellerSku || s.sku || '').trim();
          const rawTotal = Number(s.totalStock ?? s.stock ?? s.quantity);
          const reserved = Number(s.reservedStock ?? 0) || 0;
          const qty = s.availableStock !== undefined ? Number(s.availableStock) : (Number.isFinite(rawTotal) ? rawTotal - reserved : NaN);
          if (sku && Number.isFinite(qty)) stockBySku.set(sku, Math.max(0, Math.round(qty)));
        }
        nextStockToken = stRes.data?.nextToken || null;
        if (!nextStockToken) break;
      }

      const productMap = new Map();
      for (const p of rawProducts) {
        const baseName = typeof p.name === 'object' ? (p.name?.value || '') : (p.name || p.title || '');
        const cat = String(p.category?.name || p.category || 'جوميا مصر').trim();
        if (Array.isArray(p.variations) && p.variations.length) {
          for (const v of p.variations) {
            const sku = String(v.sellerSku || v.sku || v.id || '').trim();
            if (!sku) continue;
            const rawPrice = v.globalPrice?.salePrice ?? v.globalPrice?.value ?? v.price?.value ?? v.globalPrice ?? v.price ?? p.price?.value ?? p.price ?? 0;
            const stock = stockBySku.has(sku) ? stockBySku.get(sku) : Math.max(0, Number(v.stock ?? v.quantity ?? p.stock ?? 0) || 0);
            const varLabel = v.variation ? ` (${v.variation})` : '';
            productMap.set(sku, {
              sku,
              name: String(`${baseName || sku}${varLabel}`).trim(),
              price: Number(rawPrice) || 0,
              stock,
              cat
            });
          }
        } else {
          const sku = String(p.sellerSku || p.sku || p.id || '').trim();
          if (!sku) continue;
          const rawPrice = p.price?.value ?? p.globalPrice?.value ?? p.price ?? 0;
          const stock = stockBySku.has(sku) ? stockBySku.get(sku) : Math.max(0, Number(p.stock ?? p.quantity ?? 0) || 0);
          productMap.set(sku, {
            sku,
            name: String(baseName || sku || 'منتج جوميا').trim(),
            price: Number(rawPrice) || 0,
            stock,
            cat
          });
        }
      }
      const products = [...productMap.values()];

      // 4) سحب تفاصيل عناصر الطلبات من /orders/items
      const itemsByOrderId = new Map();
      const orderIds = rawOrders.map((o) => String(o.id || '').trim()).filter(Boolean);
      for (let i = 0; i < orderIds.length; i += 20) {
        const chunk = orderIds.slice(i, i + 20);
        const qs = chunk.map((id) => `orderId=${encodeURIComponent(id)}`).join('&');
        try {
          const itRes = await callWithRetry(() => callJson(fetchFn, `${base}/orders/items?${qs}`, { headers }), { ...ctx.retryOpts, maxRetries: 1 });
          if (itRes.ok && itRes.data) {
            const entries = Array.isArray(itRes.data)
              ? itRes.data
              : (Array.isArray(itRes.data.orders) ? itRes.data.orders : (Array.isArray(itRes.data.items) ? [{ orderId: chunk[0], items: itRes.data.items }] : []));
            for (const entry of entries) {
              const oid = String(entry.orderId || entry.id || '');
              const list = Array.isArray(entry.items) ? entry.items : [];
              if (oid && list.length) itemsByOrderId.set(oid, list);
            }
          }
        } catch { /* اختياري */ }
      }

      const orders = rawOrders.map((o) => {
        const oid = String(o.id || '').trim();
        const externalRef = String(o.number || oid || '').trim();
        const rawIts = itemsByOrderId.get(oid) || (Array.isArray(o.items) ? o.items : []);
        const orderItems = rawIts.map((it) => ({
          sku: String(it.sellerSku || it.product?.sellerSku || it.sku || '').trim(),
          name: String(it.product?.name || it.name || it.sellerSku || 'منتج جوميا').trim(),
          qty: Math.max(1, Number(it.quantity ?? it.qty ?? 1)),
          price: Number(it.paidPriceLocal ?? it.itemPriceLocal ?? it.price?.value ?? it.price ?? 0) || 0
        }));
        const itemsText = orderItems.length
          ? orderItems.map((it) => `${it.name}${it.qty > 1 ? ` ×${it.qty}` : ''}`).join(' + ').slice(0, 240)
          : `طلب جوميا #${externalRef}`;
        const itemsSum = orderItems.reduce((s, it) => s + it.price * it.qty, 0);
        const total = Number(o.totalAmountLocalValue ?? o.totalAmountLocal ?? o.total ?? 0) || itemsSum;
        const status = normalizeMarketplaceStatus(o.status);
        return {
          externalRef,
          customer: String(o.shippingAddress?.firstName ? `${o.shippingAddress.firstName} ${o.shippingAddress.lastName || ''}`.trim() : (o.customerName || 'عميل جوميا')).trim(),
          phone: String(o.shippingAddress?.phone || o.phone || '').trim(),
          gov: String(o.shippingAddress?.city || o.city || 'القاهرة').trim(),
          address: String(o.shippingAddress?.address || o.shippingAddress?.address1 || '').trim(),
          total: round2(Math.max(0, total)),
          pay: /cod|cash/i.test(String(o.paymentMethod || '')) ? 'عند الاستلام' : 'بطاقة بنكية',
          courier: String(o.shipmentProvider || o.shippingProvider || 'جوميا Express'),
          shipFee: round2(Number(o.shippingAmountLocal ?? o.shippingFee ?? 0) || 0),
          awbNumber: String(o.trackingNumber || rawIts[0]?.trackingNumber || '').trim(),
          status,
          returnReason: status === 3 ? String(o.returnReason || 'مرتجع جوميا') : '',
          items: itemsText,
          orderItems,
          createdAt: o.createdAt || nowIso()
        };
      }).filter((o) => o.externalRef);

      return { products, orders };
    },

    async sendStockUpdate(creds, env, item, fetchFn, ctx = {}) {
      const sku = String(item?.sku || '').trim();
      const quantity = Math.max(0, Math.floor(Number(item?.quantity ?? 0) || 0));
      const { base, headers } = await this.getAuthHeaders(creds, env, fetchFn, ctx);
      const send = () => callJson(fetchFn, `${base}/catalog/stock`, {
        method: 'PUT',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ products: [{ sellerSku: sku, stock: quantity }] })
      });
      return { sku, quantity, res: ctx.withRetry ? await callWithRetry(send, ctx.retryOpts) : await send() };
    },

    async pushStock(creds, env, sku, qty, fetchFn, ctx = {}) {
      const { res } = await this.sendStockUpdate(creds, env, { sku, quantity: qty }, fetchFn, { ...ctx, withRetry: true });
      if (!res.ok) throw connectorHttpError('Jumia Vendor Center', res, 'تحديث مخزون');
      return { ok: true, sku, qty };
    },

    async pushInventory(creds, env, item, fetchFn, ctx = {}) {
      const { sku, quantity, res } = await this.sendStockUpdate(creds, env, item, fetchFn, ctx);
      if (!res.ok) throw pushInventoryHttpError('Jumia Vendor Center', res, 'دفع المخزون');
      return { ok: true, sku, quantity };
    }
  },

  /**
   * 4. Trendyol — Official Supplier API (Order V2 + Claims + Products)
   * Docs: https://developers.trendyol.com/en
   * Auth: HTTP Basic Auth (base64(apiKey:apiSecret)) + User-Agent: "<supplierId> - SelfIntegration" + storeFrontCode
   */
  t: {
    headers(creds) {
      const basic = Buffer.from(`${creds.apiKey}:${creds.apiSecret}`).toString('base64');
      const h = {
        authorization: `Basic ${basic}`,
        'user-agent': `${creds.supplierId} - SelfIntegration`,
        accept: 'application/json'
      };
      if (creds.storeFrontCode) h.storeFrontCode = String(creds.storeFrontCode).trim().toUpperCase();
      return h;
    },

    async test(creds, env, fetchFn, ctx = {}) {
      const base = env === 'sandbox' ? PLATFORM_SCHEMAS.t.sandboxBaseUrl : PLATFORM_SCHEMAS.t.defaultBaseUrl;
      const url = `${base}/integration/product/sellers/${encodeURIComponent(creds.supplierId)}/products?size=1`;
      const res = await callWithRetry(() => callJson(fetchFn, url, { headers: this.headers(creds) }), ctx.retryOpts);
      if (!res.ok) {
        throw connectorHttpError('Trendyol', res, 'التحقق من حساب');
      }
      const total = Number(res.data?.totalElements ?? 0);
      return {
        ok: true,
        message: `تم الاتصال بنجاح بحساب ترينديول (#${creds.supplierId}) — ${total} منتج متاح.`,
        meta: { supplierId: creds.supplierId, totalProducts: total }
      };
    },

    async sync(creds, env, fetchFn, ctx = {}) {
      const base = env === 'sandbox' ? PLATFORM_SCHEMAS.t.sandboxBaseUrl : PLATFORM_SCHEMAS.t.defaultBaseUrl;
      const headers = this.headers(creds);
      const sid = encodeURIComponent(creds.supplierId);

      // 1) سحب المنتجات (مع Pagination)
      const rawProducts = [];
      let prodOk = false;
      let lastProdRes = null;
      for (let page = 0; page < 20; page++) {
        const res = await callWithRetry(() => callJson(fetchFn, `${base}/integration/product/sellers/${sid}/products?size=50&page=${page}`, { headers }), ctx.retryOpts);
        lastProdRes = res;
        if (!res.ok) break;
        prodOk = true;
        rawProducts.push(...(res.data?.content || []));
        const totalPages = Number(res.data?.totalPages || 1);
        if (page + 1 >= totalPages) break;
      }

      // 2) سحب الطلبات عبر Order V2 (شرائح 14 يومًا كحد أقصى حسب مواصفات Trendyol V2) مع fallback لـ V1
      const nowMs = Date.now();
      const windowStartMs = ctx.lastSyncAt && Number.isFinite(Date.parse(ctx.lastSyncAt))
        ? Math.max(nowMs - 30 * 86400_000, Date.parse(ctx.lastSyncAt) - 5 * 60_000)
        : nowMs - 28 * 86400_000;
      const SLICE_MS = 14 * 86400_000;

      const rawOrders = [];
      let ordersOk = false;
      let useV1Fallback = false;

      for (let sStart = windowStartMs; sStart < nowMs && !useV1Fallback; sStart += SLICE_MS) {
        const sEnd = Math.min(nowMs, sStart + SLICE_MS);
        for (let page = 0; page < 20; page++) {
          const v2Url = `${base}/integration/order/sellers/${sid}/v2/orders?startDate=${sStart}&endDate=${sEnd}&size=200&page=${page}`;
          const res = await callWithRetry(() => callJson(fetchFn, v2Url, { headers }), ctx.retryOpts).catch(() => ({ ok: false, status: 502, data: {} }));
          if (!res.ok) {
            if (page === 0 && !ordersOk && (res.status === 404 || res.status === 405)) {
              useV1Fallback = true;
            }
            break;
          }
          ordersOk = true;
          rawOrders.push(...(res.data?.content || []));
          const totalPages = Number(res.data?.totalPages || 1);
          if (page + 1 >= totalPages) break;
        }
      }

      if (useV1Fallback) {
        for (let page = 0; page < 10; page++) {
          const v1Url = `${base}/integration/order/sellers/${sid}/orders?size=50&page=${page}`;
          const res = await callWithRetry(() => callJson(fetchFn, v1Url, { headers }), ctx.retryOpts).catch(() => ({ ok: false, data: {} }));
          if (!res.ok) break;
          ordersOk = true;
          rawOrders.push(...(res.data?.content || []));
          const totalPages = Number(res.data?.totalPages || 1);
          if (page + 1 >= totalPages) break;
        }
      }

      if (!prodOk && !ordersOk) {
        throw connectorHttpError('Trendyol', lastProdRes || { status: 400 }, 'سحب بيانات');
      }

      // 3) سحب المرتجعات (/claims) لربطها مباشرة بالطلبات المرتجعة
      const returnedByOrderNo = new Map();
      try {
        const claimsUrl = `${base}/integration/order/sellers/${sid}/claims?startDate=${windowStartMs}&endDate=${nowMs}&size=100`;
        const claimsRes = await callWithRetry(() => callJson(fetchFn, claimsUrl, { headers }), { ...ctx.retryOpts, maxRetries: 1 });
        if (claimsRes.ok && Array.isArray(claimsRes.data?.content)) {
          for (const cl of claimsRes.data.content) {
            const ordNo = String(cl.orderNumber || '').trim();
            const reason = String(cl.claimItemReason?.name || cl.customerClaimItemReason?.name || cl.reason || 'مرتجع ترينديول').trim();
            if (ordNo) returnedByOrderNo.set(ordNo, reason);
          }
        }
      } catch { /* اختياري */ }

      const products = rawProducts.map((p) => ({
        sku: String(p.stockCode || p.barcode || p.productCode || '').trim(),
        name: String(p.title || p.stockCode || 'منتج ترينديول').trim(),
        price: Number(p.salePrice ?? p.listPrice ?? 0) || 0,
        stock: Math.max(0, Number(p.quantity ?? 0) || 0),
        cat: String(p.categoryName || 'ترينديول').trim()
      })).filter((p) => p.sku);

      const orders = rawOrders.map((o) => {
        const orderNo = String(o.orderNumber || o.shipmentPackageId || o.id || '').trim();
        const rawLines = Array.isArray(o.lines) ? o.lines : [];
        const orderItems = rawLines.map((l) => ({
          sku: String(l.merchantSku || l.stockCode || l.barcode || '').trim(),
          name: String(l.productName || l.merchantSku || 'منتج ترينديول').trim(),
          qty: Math.max(1, Number(l.quantity || 1)),
          price: Number(l.lineUnitPrice ?? l.price ?? l.amount ?? 0) || 0
        }));
        const itemsText = orderItems.length
          ? orderItems.map((it) => `${it.name}${it.qty > 1 ? ` ×${it.qty}` : ''}`).join(' + ').slice(0, 240)
          : `طلب ترينديول #${orderNo}`;
        const linesSum = rawLines.reduce((s, l) => s + Number(l.lineGrossAmount ?? (Number(l.lineUnitPrice ?? l.price ?? 0) * Math.max(1, Number(l.quantity || 1)))), 0);
        const total = Number(o.totalPrice ?? o.grossAmount ?? o.packageTotalPrice ?? 0) || linesSum;
        const claimReason = returnedByOrderNo.get(orderNo) || '';
        const rawStatus = o.shipmentPackageStatus || o.status || '';
        const status = claimReason ? 3 : normalizeMarketplaceStatus(rawStatus);
        return {
          externalRef: orderNo,
          customer: String(`${o.customerFirstName || ''} ${o.customerLastName || ''}`.trim() || o.shipmentAddress?.fullName || 'عميل ترينديول'),
          phone: String(o.shipmentAddress?.phone || '').trim(),
          gov: String(o.shipmentAddress?.city || 'القاهرة').trim(),
          address: String(o.shipmentAddress?.fullAddress || o.shipmentAddress?.address1 || '').trim(),
          total: round2(Math.max(0, total)),
          pay: /cod|cash/i.test(String(o.paymentMethod || '')) ? 'عند الاستلام' : 'بطاقة بنكية',
          courier: String(o.cargoProviderName || 'ترينديول شحن'),
          shipFee: round2(Number(o.cargoShippingCost || 0) || 0),
          awbNumber: String(o.cargoTrackingNumber || '').trim(),
          trackingUrl: safeTrackingUrl(o.cargoTrackingLink),
          status,
          returnReason: claimReason || (status === 3 ? 'مرتجع ترينديول' : ''),
          items: itemsText,
          orderItems,
          createdAt: safeIsoDate(o.orderDate)
        };
      }).filter((o) => o.externalRef);

      return { products, orders };
    },

    async sendStockUpdate(creds, env, item, fetchFn, ctx = {}) {
      const sku = String(item?.sku || '').trim();
      const quantity = Math.max(0, Math.floor(Number(item?.quantity ?? 0) || 0));
      const base = env === 'sandbox' ? PLATFORM_SCHEMAS.t.sandboxBaseUrl : PLATFORM_SCHEMAS.t.defaultBaseUrl;
      const sid = encodeURIComponent(creds.supplierId);
      const send = () => callJson(fetchFn, `${base}/integration/inventory/sellers/${sid}/products/price-and-inventory`, {
        method: 'POST',
        headers: { ...this.headers(creds), 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ barcode: sku, quantity }] })
      });
      return { sku, quantity, res: ctx.withRetry ? await callWithRetry(send, ctx.retryOpts) : await send() };
    },

    async pushStock(creds, env, sku, qty, fetchFn, ctx = {}) {
      const { res } = await this.sendStockUpdate(creds, env, { sku, quantity: qty }, fetchFn, { ...ctx, withRetry: true });
      if (!res.ok) throw connectorHttpError('Trendyol', res, 'تحديث مخزون');
      return { ok: true, sku, qty };
    },

    async pushInventory(creds, env, item, fetchFn, ctx = {}) {
      const { sku, quantity, res } = await this.sendStockUpdate(creds, env, item, fetchFn, ctx);
      if (!res.ok) throw pushInventoryHttpError('Trendyol', res, 'دفع المخزون');
      return { ok: true, sku, quantity };
    }
  },

  /**
   * 5. Kenzz Egypt — Kenzz Partner API
   * Docs: https://kenzz.com/partners
   * Auth: Bearer Partner API Key + X-Store-Id (+ optional X-Api-Secret)
   */
  k: {
    headers(creds) {
      const h = {
        authorization: `Bearer ${creds.apiKey}`,
        'x-store-id': creds.storeId,
        accept: 'application/json'
      };
      if (creds.apiSecret) h['x-api-secret'] = creds.apiSecret;
      return h;
    },

    async test(creds, env, fetchFn, ctx = {}) {
      const base = validateConnectorBaseUrl(
        creds.baseUrl || (env === 'sandbox' ? PLATFORM_SCHEMAS.k.sandboxBaseUrl : PLATFORM_SCHEMAS.k.defaultBaseUrl),
        'رابط كنز API',
        { cfg: ctx.cfg }
      );
      const res = await callWithRetry(() => callJson(fetchFn, `${base}/merchant/profile`, { headers: this.headers(creds) }), ctx.retryOpts);
      if (!res.ok) {
        throw connectorHttpError('Kenzz', res, 'التحقق من حساب');
      }
      return {
        ok: true,
        message: `تم الاتصال بنجاح بحساب كنز (${creds.storeId}).`,
        meta: { storeId: creds.storeId, storeName: res.data?.name || res.data?.storeName || '' }
      };
    },

    async sync(creds, env, fetchFn, ctx = {}) {
      const base = validateConnectorBaseUrl(
        creds.baseUrl || (env === 'sandbox' ? PLATFORM_SCHEMAS.k.sandboxBaseUrl : PLATFORM_SCHEMAS.k.defaultBaseUrl),
        'رابط كنز API',
        { cfg: ctx.cfg }
      );
      const headers = this.headers(creds);

      const rawProducts = [];
      let prodOk = false;
      let lastProdRes = null;
      let prodCursor = null;
      for (let page = 1; page <= 20; page++) {
        const url = prodCursor
          ? `${base}/products?limit=50&cursor=${encodeURIComponent(prodCursor)}`
          : (page === 1 ? `${base}/products?limit=50` : `${base}/products?limit=50&page=${page}`);
        const res = await callWithRetry(() => callJson(fetchFn, url, { headers }), ctx.retryOpts).catch(() => ({ ok: false, data: {} }));
        lastProdRes = res;
        if (!res.ok) break;
        prodOk = true;
        const batch = res.data?.products || res.data?.data || res.data?.items || [];
        if (!Array.isArray(batch) || !batch.length) break;
        rawProducts.push(...batch);
        prodCursor = res.data?.nextCursor || res.data?.next_cursor || res.data?.nextToken || null;
        const hasMore = Boolean(prodCursor || res.data?.hasMore || res.data?.has_more || (res.data?.totalPages && page < Number(res.data.totalPages)));
        if (!hasMore) break;
      }

      const rawOrders = [];
      let ordersOk = false;
      let ordCursor = null;
      for (let page = 1; page <= 20; page++) {
        const url = ordCursor
          ? `${base}/orders?limit=50&cursor=${encodeURIComponent(ordCursor)}`
          : (page === 1 ? `${base}/orders?limit=50` : `${base}/orders?limit=50&page=${page}`);
        const res = await callWithRetry(() => callJson(fetchFn, url, { headers }), ctx.retryOpts).catch(() => ({ ok: false, data: {} }));
        if (!res.ok) break;
        ordersOk = true;
        const batch = res.data?.orders || res.data?.data || res.data?.items || [];
        if (!Array.isArray(batch) || !batch.length) break;
        rawOrders.push(...batch);
        ordCursor = res.data?.nextCursor || res.data?.next_cursor || res.data?.nextToken || null;
        const hasMore = Boolean(ordCursor || res.data?.hasMore || res.data?.has_more || (res.data?.totalPages && page < Number(res.data.totalPages)));
        if (!hasMore) break;
      }

      if (!prodOk && !ordersOk) {
        throw connectorHttpError('Kenzz', lastProdRes || { status: 400 }, 'سحب بيانات');
      }

      const products = rawProducts.map((p) => ({
        sku: String(p.sku || p.id || '').trim(),
        name: String(p.name || p.title || 'منتج كنز').trim(),
        price: Number(p.price || 0) || 0,
        cost: Number(p.cost || 0) || 0,
        stock: Math.max(0, Number(p.stock ?? p.quantity ?? 0) || 0),
        cat: String(p.category || 'كنز مصر').trim()
      })).filter((p) => p.sku);

      const orders = rawOrders.map((o) => {
        const rawIts = Array.isArray(o.items) ? o.items : (Array.isArray(o.order_items) ? o.order_items : []);
        const orderItems = rawIts.map((it) => ({
          sku: String(it.sku || '').trim(),
          name: String(it.name || it.title || it.sku || 'منتج كنز').trim(),
          qty: Math.max(1, Number(it.qty ?? it.quantity ?? 1)),
          price: Number(it.price || 0) || 0
        }));
        const itemsText = orderItems.length
          ? orderItems.map((it) => `${it.name}${it.qty > 1 ? ` ×${it.qty}` : ''}`).join(' + ').slice(0, 240)
          : `طلب كنز #${o.order_id || o.id || ''}`;
        const itemsSum = orderItems.reduce((s, it) => s + it.price * it.qty, 0);
        const total = Number(o.total ?? o.amount ?? 0) || itemsSum;
        const status = normalizeMarketplaceStatus(o.status);
        return {
          externalRef: String(o.order_id || o.id || '').trim(),
          customer: String(o.customerName || o.customer_name || o.customer?.name || 'عميل كنز').trim(),
          phone: String(o.customerPhone || o.customer_phone || o.phone || '').trim(),
          gov: String(o.governorate || o.city || 'القاهرة').trim(),
          address: String(o.address || '').trim(),
          total: round2(Math.max(0, total)),
          pay: /cod|cash|استلام/i.test(String(o.paymentMethod || o.payment_method || '')) ? 'عند الاستلام' : 'إنستاباي',
          courier: String(o.courier || 'كنز شحن'),
          shipFee: round2(Number(o.shipping_fee ?? o.shipFee ?? 0) || 0),
          awbNumber: String(o.awbNumber || o.awb_number || o.trackingNumber || '').trim(),
          status,
          returnReason: status === 3 ? String(o.returnReason || o.return_reason || 'مرتجع كنز') : '',
          items: itemsText,
          orderItems,
          createdAt: o.createdAt || o.created_at || nowIso()
        };
      }).filter((o) => o.externalRef);

      return { products, orders };
    },

    async sendStockUpdate(creds, env, item, fetchFn, ctx = {}) {
      const sku = String(item?.sku || '').trim();
      const quantity = Math.max(0, Math.floor(Number(item?.quantity ?? 0) || 0));
      const base = validateConnectorBaseUrl(
        creds.baseUrl || (env === 'sandbox' ? PLATFORM_SCHEMAS.k.sandboxBaseUrl : PLATFORM_SCHEMAS.k.defaultBaseUrl),
        'رابط كنز API',
        { cfg: ctx.cfg }
      );
      const send = () => callJson(fetchFn, `${base}/products/${encodeURIComponent(sku)}/inventory`, {
        method: 'PUT',
        headers: { ...this.headers(creds), 'content-type': 'application/json' },
        body: JSON.stringify({ sku, stock: quantity })
      });
      return { sku, quantity, res: ctx.withRetry ? await callWithRetry(send, ctx.retryOpts) : await send() };
    },

    async pushStock(creds, env, sku, qty, fetchFn, ctx = {}) {
      const { res } = await this.sendStockUpdate(creds, env, { sku, quantity: qty }, fetchFn, { ...ctx, withRetry: true });
      if (!res.ok) throw connectorHttpError('Kenzz', res, 'تحديث مخزون');
      return { ok: true, sku, qty };
    },

    async pushInventory(creds, env, item, fetchFn, ctx = {}) {
      const { sku, quantity, res } = await this.sendStockUpdate(creds, env, item, fetchFn, ctx);
      if (!res.ok) throw pushInventoryHttpError('Kenzz', res, 'دفع المخزون');
      return { ok: true, sku, quantity };
    }
  }
};

/**
 * إنشاء خدمة الموصّلات المربوطة بقاعدة البيانات والتشفير (AES-256-GCM)
 */
function createConnectors(app) {
  const { q, tx, cfg, cipher, notify, model } = app;
  const activeLocks = new Set();
  const tokenCache = new Map();
  const jumiaRefreshLocks = new Map();
  const authFailCounts = new Map();
  let autoSyncRunning = false;
  let inventoryQueueRunning = false;
  let closed = false;

  const guardedFetch = createGuardedFetch(cfg.fetch, cfg.dnsLookup, 'رابط الـ API');
  const retryOpts = {
    baseDelayMs: cfg.retryBaseMs ?? cfg.connectorRetryBaseMs ?? 40,
    ...(cfg.maxRetryAfterMs !== undefined ? { maxRetryAfterMs: cfg.maxRetryAfterMs } : {})
  };

  function buildAdapterCtx(userId, platform, extra = {}) {
    return {
      userId,
      cfg,
      tokenCache,
      refreshLocks: jumiaRefreshLocks,
      amazonClientId: cfg?.amazonClientId || '',
      amazonClientSecret: cfg?.amazonClientSecret || '',
      retryOpts,
      onCredentialsUpdated: (nextCreds) => persistUpdatedCreds(userId, platform, nextCreds),
      ...extra
    };
  }

  function decryptRawRowCreds(row) {
    if (!row || !row.creds_enc) return {};
    try {
      const plain = cipher.decrypt(row.creds_enc);
      const parsed = parseJson(plain, {});
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function resolveRowCreds(row, platform = row?.platform) {
    const creds = decryptRawRowCreds(row);
    if (platform === 'a') {
      const serverCid = String(cfg?.amazonClientId || '').trim();
      const serverCsec = String(cfg?.amazonClientSecret || '').trim();
      const rawCid = String(creds.clientId || '').trim();
      if (!rawCid && serverCid) creds.clientId = serverCid;
      if (!String(creds.clientSecret || '').trim() && serverCsec && (!rawCid || !serverCid || rawCid === serverCid)) {
        creds.clientSecret = serverCsec;
      }
    }
    return creds;
  }

  /** حفظ تحديث تلقائي لمفاتيح الاتصال (مثل تدوير Jumia Refresh Token أو اكتشاف Shop ID) مشفّرًا بـ AES-256-GCM */
  async function persistUpdatedCreds(userId, platform, nextCreds) {
    try {
      const enc = cipher.encrypt(JSON.stringify(nextCreds));
      await q('UPDATE marketplace_connections SET creds_enc = ?, updated_at = ? WHERE user_id = ? AND platform = ?')
        .run(enc, nowIso(), userId, platform);
    } catch (_) { /* لا نوقف المزامنة عند خطأ حفظ عارض */ }
  }

  function clearUserTokenState(userId) {
    for (const k of tokenCache.keys()) {
      if (k.includes(`:${userId}:`)) tokenCache.delete(k);
    }
    for (const k of jumiaRefreshLocks.keys()) {
      if (k.includes(`:${userId}:`)) jumiaRefreshLocks.delete(k);
    }
  }

  function formatRow(platform, row) {
    const schema = PLATFORM_SCHEMAS[platform];
    if (!row) {
      return {
        platform,
        name: schema.name,
        sandboxUnverified: Boolean(schema.sandboxUnverified),
        configured: false,
        enabled: false,
        environment: 'production',
        status: 'disconnected',
        credentials: maskCredentials(platform, {}),
        lastTestedAt: null,
        lastSyncAt: null,
        lastError: '',
        stats: {}
      };
    }
    const rawCreds = decryptRawRowCreds(row);
    const resolvedCreds = resolveRowCreds(row, platform);
    const masked = maskCredentials(platform, rawCreds);
    if (platform === 'a') {
      if (!rawCreds.clientId && resolvedCreds.clientId) masked.clientId = resolvedCreds.clientId;
      if (!rawCreds.clientSecret && resolvedCreds.clientSecret) {
        masked.clientSecret = { configured: true, masked: '••••' };
      }
    }
    const hasRequired = schema.fields.filter((f) => f.required).every((f) => Boolean(resolvedCreds[f.name]));
    return {
      platform,
      name: schema.name,
      sandboxUnverified: Boolean(schema.sandboxUnverified),
      configured: hasRequired,
      enabled: Boolean(row.enabled),
      environment: row.environment || 'production',
      status: row.status || (hasRequired ? 'configured' : 'disconnected'),
      credentials: masked,
      lastTestedAt: row.last_tested_at || null,
      lastSyncAt: row.last_sync_at || null,
      lastError: row.last_error || '',
      stats: parseJson(row.stats_json, {})
    };
  }

  async function listForUser(userId) {
    const rows = await q('SELECT * FROM marketplace_connections WHERE user_id = ?').all(userId);
    const byPlatform = new Map(rows.map((r) => [r.platform, r]));
    return PLATFORM_KEYS.map((p) => formatRow(p, byPlatform.get(p)));
  }

  async function listSyncRuns(userId, limit = 10) {
    const rows = await q(`SELECT id, platform, started_at, finished_at, orders_new, orders_updated, error
      FROM connector_sync_runs WHERE user_id = ? ORDER BY id DESC LIMIT ?`)
      .all(userId, Math.min(50, Math.max(1, Number(limit) || 10)));
    return rows.map((r) => ({
      id: r.id,
      platform: r.platform,
      platformName: MARKETS[r.platform]?.name || r.platform,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      ordersNew: r.orders_new,
      ordersUpdated: r.orders_updated,
      error: r.error || ''
    }));
  }

  async function getRow(userId, platform) {
    if (!PLATFORM_KEYS.includes(platform)) throw bad('منصة غير مدعومة');
    return await q('SELECT * FROM marketplace_connections WHERE user_id = ? AND platform = ?').get(userId, platform);
  }

  async function saveConnection(userId, platform, { credentials, environment = 'production', enabled = true }) {
    if (!PLATFORM_KEYS.includes(platform)) throw bad('منصة غير مدعومة');
    const env = environment === 'sandbox' ? 'sandbox' : 'production';
    const existingRow = await getRow(userId, platform);
    const existingCreds = decryptRawRowCreds(existingRow);
    const merged = validateAndMergeCredentials(platform, credentials, existingCreds, { cfg });
    const enc = cipher.encrypt(JSON.stringify(merged));
    const now = nowIso();
    const endpointUrl = merged.baseUrl || (env === 'sandbox' ? PLATFORM_SCHEMAS[platform].sandboxBaseUrl : PLATFORM_SCHEMAS[platform].defaultBaseUrl);

    // مسح أي توكن مخزن مؤقتًا لهذا المستخدم والمنصة بعد تحديث المفاتيح
    clearUserTokenState(userId);

    if (existingRow) {
      await q(`UPDATE marketplace_connections
         SET enabled = ?, environment = ?, creds_enc = ?, endpoint_url = ?, status = 'configured', last_error = '', updated_at = ?
         WHERE user_id = ? AND platform = ?`)
        .run(enabled ? 1 : 0, env, enc, endpointUrl, now, userId, platform);
    } else {
      await q(`INSERT INTO marketplace_connections
         (user_id, platform, enabled, environment, creds_enc, endpoint_url, status, last_error, stats_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'configured', '', '{}', ?, ?)`)
        .run(userId, platform, enabled ? 1 : 0, env, enc, endpointUrl, now, now);
    }
    return formatRow(platform, await getRow(userId, platform));
  }

  async function deleteConnection(userId, platform) {
    if (!PLATFORM_KEYS.includes(platform)) throw bad('منصة غير مدعومة');
    await q('DELETE FROM marketplace_connections WHERE user_id = ? AND platform = ?').run(userId, platform);
    clearUserTokenState(userId);
    return formatRow(platform, null);
  }

  async function recordAuthFailure(userId, platform, err) {
    const key = `${userId}:${platform}`;
    if (!err || !err.authFailure) {
      authFailCounts.delete(key);
      return;
    }
    const next = (authFailCounts.get(key) || 0) + 1;
    authFailCounts.set(key, next);
    if (next >= 3 && typeof app.sendSecurityAlert === 'function') {
      authFailCounts.set(key, 0);
      try {
        await app.sendSecurityAlert({
          severity: 'medium',
          title: `فشل متكرر في مصادقة موصّل ${MARKETS[platform]?.name || platform}`,
          details: { userId, platform, status: err.upstreamStatus || 401 }
        });
      } catch (_) {}
    }
  }

  async function testConnection(userId, platform) {
    const row = await getRow(userId, platform);
    if (!row || !row.creds_enc) {
      throw bad(`أضف بيانات API الخاصة بمنصة ${MARKETS[platform]?.name || platform} أولًا قبل اختبار الاتصال.`);
    }
    const creds = resolveRowCreds(row, platform);
    const adapter = ADAPTERS[platform];
    const now = nowIso();
    try {
      const res = await adapter.test(creds, row.environment || 'production', guardedFetch, buildAdapterCtx(userId, platform));
      authFailCounts.delete(`${userId}:${platform}`);
      await q(`UPDATE marketplace_connections
         SET status = 'connected', last_tested_at = ?, last_error = '', updated_at = ?
         WHERE user_id = ? AND platform = ?`)
        .run(now, now, userId, platform);
      return { ok: true, message: res.message, meta: res.meta || {}, connection: formatRow(platform, await getRow(userId, platform)) };
    } catch (err) {
      await recordAuthFailure(userId, platform, err);
      const errMsg = String(err?.message || 'فشل الاتصال بالمنصة').slice(0, 300);
      await q(`UPDATE marketplace_connections
         SET status = 'error', last_tested_at = ?, last_error = ?, updated_at = ?
         WHERE user_id = ? AND platform = ?`)
        .run(now, errMsg, now, userId, platform);
      return { ok: false, message: errMsg, connection: formatRow(platform, await getRow(userId, platform)) };
    }
  }

  /**
   * سحب المنتجات والطلبات الحقيقية من المنصة وبناء كامل بيانات الموقع منها بدون تكرار (Idempotent)
   */
  async function syncPlatform(userId, platform) {
    const lockKey = `${userId}:${platform}`;
    if (activeLocks.has(lockKey)) {
      return { live: true, ok: false, skipped: true, platform, reason: 'عملية مزامنة جارية بالفعل لهذه المنصة' };
    }
    const row = await getRow(userId, platform);
    if (!row || !row.creds_enc) {
      return { live: false, platform, skipped: true, reason: 'لم يتم إدخال مفتاح API بعد' };
    }
    activeLocks.add(lockKey);
    const creds = resolveRowCreds(row, platform);
    const adapter = ADAPTERS[platform];
    const startedAt = nowIso();
    const sourceName = PLATFORM_SOURCE[platform] || platform;
    const defaultCourier = DEFAULT_PLATFORM_COURIER[platform] || 'بوسطة';
    const runInfo = await q('INSERT INTO connector_sync_runs (user_id, platform, started_at) VALUES (?, ?, ?)').run(userId, platform, startedAt);
    const runId = Number(runInfo.lastInsertRowid);

    try {
      const pulled = await adapter.sync(creds, row.environment || 'production', guardedFetch, buildAdapterCtx(userId, platform, {
        lastSyncAt: row.last_sync_at || null,
        amazonPiiEnabled: Boolean(cfg.amazonPiiEnabled)
      }));
      authFailCounts.delete(lockKey);
      const now = nowIso();
      const summary = await tx(async () => {
        let importedProducts = 0;
        let updatedProducts = 0;
        let skippedProductsOverLimit = 0;
        let importedOrders = 0;
        let updatedOrders = 0;
        let skippedOrders = 0;

        const userRow = await q('SELECT order_seq, plan FROM users WHERE id = ?').get(userId);
        const userPlan = PLANS[userRow?.plan] || PLANS.free;
        const maxProducts = userPlan && typeof userPlan.products === 'number' ? userPlan.products : null;
        let currentProductCount = maxProducts !== null
          ? Number((await q('SELECT COUNT(*) AS n FROM products WHERE user_id = ?').get(userId))?.n || 0)
          : 0;

        // 1) تحديث/إضافة المنتجات أولًا مع الحفاظ الكامل على تكلفة الشراء اليدوية التي أدخلها التاجر
        const syncedProductIds = new Set();
        const stockAffectedProductIds = new Set();
        for (const p of pulled.products || []) {
          const sku = String(p.sku || '').slice(0, 40);
          if (!sku) continue;
          const incomingPrice = Number(p.price) > 0 ? round2(Number(p.price)) : 0;
          const incomingCost = Number(p.cost) > 0 ? round2(Number(p.cost)) : 0;
          const incomingStock = Math.max(0, Math.round(Number(p.stock) || 0));
          const linkMatch = await q('SELECT product_id FROM product_channel_links WHERE user_id = ? AND platform = ? AND LOWER(channel_sku) = LOWER(?)').get(userId, platform, sku);
          const existing = (linkMatch && await q('SELECT id, price, cost, cost_is_estimated, markets, stock FROM products WHERE id = ? AND user_id = ?').get(linkMatch.product_id, userId))
            || await q('SELECT id, price, cost, cost_is_estimated, markets, stock FROM products WHERE user_id = ? AND sku = ?').get(userId, sku);
          let prodId;
          if (existing) {
            const mSet = new Set(String(existing.markets || '').split('').filter(Boolean));
            mSet.add(platform);
            const nextPrice = incomingPrice > 0 ? incomingPrice : Number(existing.price || 0);
            // لا نستبدل أبدًا تكلفة الشراء الحقيقية التي أدخلها التاجر؛ نحدّثها فقط إن كانت 0 ووصلت تكلفة من الـ API
            const nextCost = Number(existing.cost || 0) > 0 ? Number(existing.cost) : incomingCost;
            const nextCostEst = nextCost > 0 ? 0 : Number(existing.cost_is_estimated || 1);
            await q('UPDATE products SET name = ?, price = ?, cost = ?, cost_is_estimated = ?, stock = ?, markets = ?, updated_at = ? WHERE id = ?')
              .run(String(p.name || sku).slice(0, 120), nextPrice, nextCost, nextCostEst, incomingStock, [...mSet].join(''), now, existing.id);
            prodId = Number(existing.id);
            syncedProductIds.add(prodId);
            updatedProducts++;
          } else {
            if (maxProducts !== null && currentProductCount >= maxProducts) {
              skippedProductsOverLimit++;
              continue;
            }
            const costIsEst = incomingCost > 0 ? 0 : 1;
            const insProd = await q(`INSERT INTO products (user_id, name, sku, cat, markets, price, cost, cost_is_estimated, stock, approval_status, source, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`)
              .run(userId, String(p.name || sku).slice(0, 120), sku, String(p.cat || 'عام').slice(0, 40), platform, incomingPrice, incomingCost, costIsEst, incomingStock, sourceName, now, now);
            prodId = Number(insProd.lastInsertRowid);
            syncedProductIds.add(prodId);
            importedProducts++;
            currentProductCount++;
          }
          await q(`INSERT INTO product_channel_links (user_id, product_id, platform, channel_sku, external_id, sync_status, updated_at)
             VALUES (?, ?, ?, ?, ?, 'idle', ?)
             ON CONFLICT(user_id, product_id, platform) DO UPDATE SET
               channel_sku = COALESCE(NULLIF(product_channel_links.channel_sku, ''), excluded.channel_sku),
               updated_at = excluded.updated_at`)
            .run(userId, prodId, platform, sku, String(p.externalId || ''), now);
        }

        // خريطة المنتجات بالـ SKU وبروابط القنوات المخصصة (product_channel_links) لربط order_items الحقيقية
        const prodRows = await q('SELECT id, sku, name, cost, packaging_cost, stock, safety_stock, auto_push_stock, markets FROM products WHERE user_id = ?').all(userId);
        const prodById = new Map(prodRows.map((pr) => [Number(pr.id), pr]));
        const prodBySku = new Map(prodRows.map((pr) => [String(pr.sku).toLowerCase(), pr]));
        const prodByName = new Map(prodRows.map((pr) => [String(pr.name).toLowerCase(), pr]));
        const linkRows = await q('SELECT product_id, channel_sku FROM product_channel_links WHERE user_id = ? AND platform = ?').all(userId, platform);
        const prodByChannelSku = new Map();
        for (const lr of linkRows) {
          const pr = prodById.get(Number(lr.product_id));
          if (pr && lr.channel_sku) prodByChannelSku.set(String(lr.channel_sku).toLowerCase(), pr);
        }

        // 2) تحديث/إضافة الطلبات + ربط العملاء (CRM) + ربط order_items + استهلاك FIFO COGS + خصم المخزون
        let nextSeq = Number(userRow?.order_seq || 1000);
        for (const o of pulled.orders || []) {
          const extRef = String(o.externalRef || '').slice(0, 80);
          if (!extRef) continue;
          const nextStatus = Number(o.status || 0);
          const incomingTotal = round2(Math.max(0, Number(o.total) || 0));
          const incomingAwb = String(o.awbNumber || '').trim().slice(0, 80);
          const incomingTrack = safeTrackingUrl(o.trackingUrl);
          const incomingReturnReason = String(o.returnReason || '').trim().slice(0, 200);

          const exists = await q('SELECT id, status, total, delivered_at, cancelled_at, return_reason, awb_number, tracking_url, fulfillment_channel, approval_status FROM orders WHERE user_id = ? AND market = ? AND external_ref = ?')
            .get(userId, platform, extRef);
          if (exists) {
            const nextDeliveredAt = nextStatus === 2 && !exists.delivered_at ? now : exists.delivered_at;
            const nextCancelledAt = nextStatus === 4 && !exists.cancelled_at ? now : exists.cancelled_at;
            const nextReturnReason = incomingReturnReason || exists.return_reason || '';
            const nextAwb = incomingAwb || exists.awb_number || '';
            const nextTrack = incomingTrack || exists.tracking_url || '';
            const nextTotal = incomingTotal > 0 ? incomingTotal : Number(exists.total || 0);
            const changed = exists.status !== nextStatus
              || nextAwb !== (exists.awb_number || '')
              || nextTrack !== (exists.tracking_url || '')
              || nextReturnReason !== (exists.return_reason || '')
              || (incomingTotal > 0 && Math.abs(nextTotal - Number(exists.total || 0)) >= 0.01);

            if (changed) {
              const prevStatus = Number(exists.status);
              const transitioningToReturnOrCancel = (nextStatus === 3 || nextStatus === 4) && (prevStatus === 0 || prevStatus === 1);
              if (transitioningToReturnOrCancel) {
                const upd = await q(`UPDATE orders
                   SET status = ?, total = ?, delivered_at = ?, cancelled_at = ?, return_reason = ?, awb_number = ?, tracking_url = ?
                   WHERE id = ? AND user_id = ? AND status IN (0, 1)`)
                  .run(nextStatus, nextTotal, nextDeliveredAt, nextCancelledAt, nextReturnReason, nextAwb, nextTrack, exists.id, userId);
                if (upd.changes === 1) {
                  updatedOrders++;
                  const isMktFulfilled = /^(AFN|FBN|FBJ)$/i.test(String(exists.fulfillment_channel || o.fulfillmentChannel || '').trim());
                  if (exists.approval_status !== 'rejected') {
                    await restoreFifoBatches(q, { userId, orderId: exists.id });
                    if (!isMktFulfilled) {
                      const restockItems = await q('SELECT product_id, qty FROM order_items WHERE order_id = ? AND product_id IS NOT NULL').all(exists.id);
                      for (const it of restockItems) {
                        const pid = Number(it.product_id);
                        if (!syncedProductIds.has(pid)) {
                          await q('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ? AND user_id = ?')
                            .run(Math.max(0, Number(it.qty) || 0), now, pid, userId);
                          stockAffectedProductIds.add(pid);
                        }
                      }
                    }
                  }
                } else {
                  skippedOrders++;
                }
              } else {
                await q(`UPDATE orders
                   SET status = ?, total = ?, delivered_at = ?, cancelled_at = ?, return_reason = ?, awb_number = ?, tracking_url = ?
                   WHERE id = ? AND user_id = ?`)
                  .run(nextStatus, nextTotal, nextDeliveredAt, nextCancelledAt, nextReturnReason, nextAwb, nextTrack, exists.id, userId);
                updatedOrders++;
              }
            } else {
              skippedOrders++;
            }
            continue;
          }

          nextSeq += 1;
          const resolvedItems = [];
          if (Array.isArray(o.orderItems) && o.orderItems.length) {
            for (const it of o.orderItems) {
              const skuKey = String(it.sku || '').trim().toLowerCase();
              const nameKey = String(it.name || '').trim().toLowerCase();
              const matched = (skuKey && prodByChannelSku.get(skuKey))
                || (skuKey && prodBySku.get(skuKey))
                || (nameKey && prodByName.get(nameKey))
                || null;
              const qty = Math.max(1, Number(it.qty) || 1);
              const price = round2(Math.max(0, Number(it.price) || 0));
              resolvedItems.push({
                productId: matched ? matched.id : null,
                matched,
                name: String(it.name || matched?.name || 'منتج').slice(0, 120),
                qty,
                price,
                cost: matched && Number(matched.cost) > 0 ? round2(Number(matched.cost)) : 0
              });
            }
          }

          const total = incomingTotal > 0
            ? incomingTotal
            : round2(resolvedItems.reduce((s, it) => s + it.price * it.qty, 0));
          const fulfillmentChannel = String(o.fulfillmentChannel || '').trim();
          const isMarketplaceFulfilled = /^(AFN|FBN|FBJ)$/i.test(fulfillmentChannel);
          const courier = String(o.courier || defaultCourier).slice(0, 60);
          const shipFee = Number.isFinite(Number(o.shipFee)) && Number(o.shipFee) >= 0 ? round2(Number(o.shipFee)) : 0;

          const custName = String(o.customer || 'عميل المنصة').slice(0, 80);
          const custPhone = String(o.phone || '').slice(0, 30);
          const custGov = String(o.gov || 'القاهرة').slice(0, 40);
          const custAddr = String(o.address || '').slice(0, 200);
          const customerId = model?.upsertCustomerForOrder
            ? await model.upsertCustomerForOrder({ userId, name: custName, phone: custPhone, gov: custGov, address: custAddr, now: String(o.createdAt || now) })
            : null;
          const encName = model?.enc ? model.enc(custName) : custName;
          const encPhone = model?.enc ? model.enc(custPhone) : custPhone;
          const phHash = model?.phoneHash ? model.phoneHash(custPhone) : '';
          const encAddr = model?.enc ? model.enc(custAddr) : custAddr;
          const deliveredAt = nextStatus === 2 ? now : null;
          const cancelledAt = nextStatus === 4 ? now : null;

          const orderInfo = await q(`INSERT INTO orders
             (user_id, customer_id, no, market, customer, phone, phone_hash, gov, address, pay, courier, total, cost_total, packaging_total, cost_estimated, ship_fee, fulfillment_channel, status, items, approval_status, external_ref, source, delivered_at, cancelled_at, return_reason, awb_number, tracking_url, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              userId, customerId, nextSeq, platform,
              encName, encPhone, phHash, custGov, encAddr,
              String(o.pay || 'عند الاستلام'),
              courier,
              total, shipFee, fulfillmentChannel,
              nextStatus,
              String(o.items || `طلب ${MARKETS[platform]?.name || platform}`).slice(0, 240),
              extRef,
              sourceName,
              deliveredAt,
              cancelledAt,
              incomingReturnReason,
              incomingAwb,
              incomingTrack,
              String(o.createdAt || now)
            );
          const orderId = Number(orderInfo.lastInsertRowid);

          let matchedCostTotal = 0;
          let packagingTotal = 0;
          let anyMissingCost = resolvedItems.length === 0;
          for (const it of resolvedItems) {
            let unitCost = it.cost;
            if (it.productId && nextStatus !== 4) {
              const fifo = await consumeFifoCost(q, { userId, productId: it.productId, qty: it.qty, orderId });
              unitCost = fifo.unitCostAvg;
              matchedCostTotal += fifo.totalCost;
              packagingTotal += fifo.packagingTotal;
              if (fifo.costMissing) anyMissingCost = true;
            } else {
              matchedCostTotal += unitCost * it.qty;
              if (unitCost <= 0) anyMissingCost = true;
            }
            await q('INSERT INTO order_items (order_id, product_id, name, qty, price, cost) VALUES (?, ?, ?, ?, ?, ?)')
              .run(orderId, it.productId, it.name, it.qty, it.price, unitCost);
            // خصم المخزون المركزي الذري لمرة واحدة لكل طلب جديد غير ملغي (ومزامنة باقي القنوات لمنع البيع الزائد)
            if (it.productId && !syncedProductIds.has(Number(it.productId)) && !isMarketplaceFulfilled && nextStatus !== 3 && nextStatus !== 4) {
              await q('UPDATE products SET stock = CASE WHEN stock > ? THEN stock - ? ELSE 0 END, updated_at = ? WHERE id = ? AND user_id = ?')
                .run(it.qty, it.qty, now, it.productId, userId);
              stockAffectedProductIds.add(Number(it.productId));
            }
          }
          await q('UPDATE orders SET cost_total = ?, packaging_total = ?, cost_estimated = ? WHERE id = ?')
            .run(round2(matchedCostTotal), round2(packagingTotal), anyMissingCost ? 1 : 0, orderId);
          importedOrders++;
        }
        await q('UPDATE users SET order_seq = ?, last_sync_at = ? WHERE id = ?').run(nextSeq, now, userId);

        const stats = {
          importedProducts,
          updatedProducts,
          skippedProductsOverLimit,
          importedOrders,
          updatedOrders,
          skippedOrders,
          lastRunAt: now,
          ...(skippedProductsOverLimit > 0
            ? { warning: `تم تخطي ${skippedProductsOverLimit} منتج جديد لتجاوز الحد الأقصى لباقة ${userPlan.name} (${maxProducts} منتج).` }
            : {})
        };
        await q(`UPDATE marketplace_connections
           SET status = 'connected', last_sync_at = ?, last_tested_at = COALESCE(last_tested_at, ?), last_error = '', stats_json = ?, updated_at = ?
           WHERE user_id = ? AND platform = ?`)
          .run(now, now, JSON.stringify(stats), now, userId, platform);

        await q("UPDATE connector_sync_runs SET finished_at = ?, orders_new = ?, orders_updated = ?, error = '' WHERE id = ?")
          .run(now, importedOrders, updatedOrders, runId);

        return { ...stats, stockAffectedProductIds: [...stockAffectedProductIds] };
      });

      // دفع تحديث المخزون اللحظي لباقي القنوات المتصلة (باستثناء المنصة التي ورد منها الطلب) لمنع البيع الزائد
      let stockSyncQueued = 0;
      for (const pid of summary.stockAffectedProductIds || []) {
        stockSyncQueued += await enqueueStockSyncForProduct(userId, pid, {
          excludePlatform: platform,
          reason: `order_imported:${platform}`
        });
      }

      const { stockAffectedProductIds: _drop, ...cleanSummary } = summary;
      return {
        live: true,
        ok: true,
        platform,
        name: MARKETS[platform]?.name || platform,
        ...cleanSummary,
        stockSyncQueued,
        connection: formatRow(platform, await getRow(userId, platform))
      };
    } catch (err) {
      await recordAuthFailure(userId, platform, err);
      const finishedAt = nowIso();
      const errMsg = String(err?.message || 'فشلت مزامنة البيانات مع المنصة').slice(0, 300);
      await q(`UPDATE marketplace_connections
         SET status = 'error', last_error = ?, updated_at = ?
         WHERE user_id = ? AND platform = ?`)
        .run(errMsg, finishedAt, userId, platform);
      await q('UPDATE connector_sync_runs SET finished_at = ?, error = ? WHERE id = ?').run(finishedAt, errMsg, runId);
      return {
        live: true,
        ok: false,
        platform,
        name: MARKETS[platform]?.name || platform,
        error: errMsg,
        connection: formatRow(platform, await getRow(userId, platform))
      };
    } finally {
      activeLocks.delete(lockKey);
    }
  }

  async function syncAllActiveConnections() {
    if (autoSyncRunning) return { skipped: true, reason: 'already_running', results: [] };
    autoSyncRunning = true;
    const results = [];
    try {
      const rows = await q(`SELECT mc.user_id, mc.platform
        FROM marketplace_connections mc
        JOIN users u ON u.id = mc.user_id
        WHERE mc.status = 'connected' AND mc.enabled = 1 AND u.status = 'active' AND u.is_demo = 0`).all();

      for (const row of rows) {
        const res = await syncPlatform(row.user_id, row.platform);
        results.push({ userId: row.user_id, ...res });
        if (typeof notify === 'function' && res && res.live) {
          if (res.ok && res.importedOrders > 0) {
            await notify(
              row.user_id,
              'ok',
              `وصلت ${res.importedOrders} طلبات جديدة من ${res.name}`,
              `تم سحب ${res.importedOrders} طلب جديد وتحديث ${res.updatedProducts + res.importedProducts} منتج عبر المزامنة التلقائية.`,
              '#/ord'
            );
          } else if (!res.ok && !res.skipped) {
            await notify(
              row.user_id,
              'error',
              `تعذّرت المزامنة التلقائية مع ${res.name}`,
              res.error || 'تحقق من صلاحية مفاتيح API من صفحة التكاملات.',
              '#/int'
            );
          }
        }
      }
      return { skipped: false, count: results.length, results };
    } finally {
      autoSyncRunning = false;
    }
  }

  /**
   * جدولة دفع تحديثات المخزون ثنائي الاتجاه إلى جميع الأسواق المتصلة للمنتج عبر طابور المزامنة (sync_outbox)
   */
  async function enqueueStockPush(userId, product) {
    if (closed || !product || !product.sku) return 0;
    const marketsStr = String(product.markets || '');
    const activeConns = await q(`SELECT platform FROM marketplace_connections
      WHERE user_id = ? AND enabled = 1 AND creds_enc <> '' AND status IN ('connected', 'configured')`).all(userId);
    const publishedStock = Math.max(0, Math.floor(Number(product.stock || 0)) - Math.max(0, Math.floor(Number(product.safety_stock || 0))));
    const now = nowIso();
    let queued = 0;
    for (const c of activeConns) {
      if (marketsStr && !marketsStr.includes(c.platform)) continue;
      const existing = await q("SELECT id FROM sync_outbox WHERE user_id = ? AND platform = ? AND sku = ? AND status = 'pending'").get(userId, c.platform, product.sku);
      if (existing) {
        await q('UPDATE sync_outbox SET qty = ?, product_id = ?, next_retry_at = ?, updated_at = ? WHERE id = ?')
          .run(publishedStock, product.id || null, now, now, existing.id);
      } else {
        await q(`INSERT INTO sync_outbox (user_id, platform, product_id, sku, qty, status, attempts, next_retry_at, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, '', ?, ?)`)
          .run(userId, c.platform, product.id || null, product.sku, publishedStock, now, now, now);
      }
      queued++;
    }
    return queued;
  }

  const outboxLocks = new Set();
  async function processSyncOutbox(limit = 20, { userId = null } = {}) {
    const scopeKey = userId != null ? `u:${Number(userId)}` : 'global';
    if (outboxLocks.has(scopeKey) || (userId != null && outboxLocks.has('global'))) {
      return { skipped: true, processed: 0, succeeded: 0, failed: 0 };
    }
    outboxLocks.add(scopeKey);
    let processed = 0, succeeded = 0, failed = 0;
    try {
      const now = nowIso();
      const maxJobs = Math.min(100, Math.max(1, Number(limit) || 20));
      const jobs = userId != null
        ? await q(`SELECT so.* FROM sync_outbox so
             JOIN users u ON u.id = so.user_id
             WHERE so.user_id = ? AND so.status = 'pending' AND so.next_retry_at <= ?
               AND u.status = 'active' AND u.is_demo = 0
             ORDER BY so.id ASC LIMIT ?`).all(Number(userId), now, maxJobs)
        : await q(`SELECT so.* FROM sync_outbox so
             JOIN users u ON u.id = so.user_id
             WHERE so.status = 'pending' AND so.next_retry_at <= ?
               AND u.status = 'active' AND u.is_demo = 0
             ORDER BY so.id ASC LIMIT ?`).all(now, maxJobs);
      for (const job of jobs) {
        if (closed) break;
        processed++;
        const jobUpdatedAt = String(job.updated_at || '');
        const coveredByInvQueue = job.product_id != null
          ? await q(`SELECT id FROM inventory_sync_queue
               WHERE user_id = ? AND product_id = ? AND platform = ?
                 AND (status IN ('pending', 'processing')
                   OR (status = 'done' AND updated_at > ?)
                   OR (status = 'done' AND updated_at = ? AND desired_stock = ?))
               LIMIT 1`).get(job.user_id, job.product_id, job.platform, jobUpdatedAt, jobUpdatedAt, Number(job.qty || 0))
          : await q(`SELECT id FROM inventory_sync_queue
               WHERE user_id = ? AND channel_sku = ? AND platform = ?
                 AND (status IN ('pending', 'processing')
                   OR (status = 'done' AND updated_at > ?)
                   OR (status = 'done' AND updated_at = ? AND desired_stock = ?))
               LIMIT 1`).get(job.user_id, job.sku, job.platform, jobUpdatedAt, jobUpdatedAt, Number(job.qty || 0));
        if (coveredByInvQueue) {
          await q("UPDATE sync_outbox SET status = 'done', last_error = '', updated_at = ? WHERE id = ?").run(nowIso(), job.id);
          succeeded++;
          continue;
        }
        const row = await q('SELECT * FROM marketplace_connections WHERE user_id = ? AND platform = ? AND enabled = 1').get(job.user_id, job.platform);
        const adapter = ADAPTERS[job.platform];
        if (!row || !row.creds_enc || !adapter || typeof adapter.pushStock !== 'function') {
          await q("UPDATE sync_outbox SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .run('لا يوجد اتصال نشط بهذه المنصة', nowIso(), job.id);
          failed++;
          continue;
        }
        try {
          const creds = resolveRowCreds(row, job.platform);
          const linkRow = job.product_id != null
            ? await q('SELECT channel_sku FROM product_channel_links WHERE user_id = ? AND product_id = ? AND platform = ?').get(job.user_id, job.product_id, job.platform)
            : null;
          const targetSku = String(linkRow?.channel_sku || job.sku || '').trim();
          await adapter.pushStock(creds, row.environment || 'production', targetSku, job.qty, guardedFetch, buildAdapterCtx(job.user_id, job.platform));
          await q("UPDATE sync_outbox SET status = 'done', last_error = '', updated_at = ? WHERE id = ?").run(nowIso(), job.id);
          succeeded++;
        } catch (err) {
          const attempts = Number(job.attempts || 0) + 1;
          const errMsg = String(err?.message || 'فشل دفع تحديث المخزون').slice(0, 300);
          if (attempts >= 5) {
            await q("UPDATE sync_outbox SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?")
              .run(attempts, errMsg, nowIso(), job.id);
          } else {
            const backoffSec = (2 ** attempts) * 30;
            const nextRetry = new Date(Date.now() + backoffSec * 1000).toISOString();
            await q("UPDATE sync_outbox SET attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
              .run(attempts, nextRetry, errMsg, nowIso(), job.id);
          }
          failed++;
        }
      }
      return { skipped: false, processed, succeeded, failed };
    } finally {
      outboxLocks.delete(scopeKey);
    }
  }

  async function listOutbox(userId, limit = 20) {
    const rows = await q('SELECT * FROM sync_outbox WHERE user_id = ? ORDER BY id DESC LIMIT ?')
      .all(userId, Math.min(50, Math.max(1, Number(limit) || 20)));
    return rows.map((j) => ({
      id: j.id,
      platform: j.platform,
      platformName: MARKETS[j.platform]?.name || j.platform,
      productId: j.product_id,
      sku: j.sku,
      qty: j.qty,
      status: j.status,
      attempts: j.attempts,
      nextRetryAt: j.next_retry_at,
      lastError: j.last_error || '',
      createdAt: j.created_at,
      updatedAt: j.updated_at
    }));
  }

  // ── Task 1: Two-Way Real-Time Anti-Overselling Inventory Sync Queue & Channel Links ──

  async function getProductChannelLinks(userId, productId = null) {
    const rows = productId != null
      ? await q('SELECT * FROM product_channel_links WHERE user_id = ? AND product_id = ? ORDER BY platform ASC').all(userId, Number(productId))
      : await q('SELECT * FROM product_channel_links WHERE user_id = ? ORDER BY product_id DESC, platform ASC').all(userId);
    return rows.map((r) => ({
      id: r.id,
      productId: r.product_id,
      platform: r.platform,
      platformName: MARKETS[r.platform]?.name || r.platform,
      channelSku: r.channel_sku,
      externalId: r.external_id || '',
      lastPushedStock: r.last_pushed_stock == null ? null : Number(r.last_pushed_stock),
      lastPushedAt: r.last_pushed_at || null,
      syncStatus: r.sync_status || 'idle',
      lastError: r.last_error || '',
      updatedAt: r.updated_at
    }));
  }

  async function setProductChannelLinks(userId, productId, channelsInput = {}) {
    const prod = await q('SELECT * FROM products WHERE id = ? AND user_id = ?').get(Number(productId), userId);
    if (!prod) throw new HttpError(404, 'المنتج غير موجود');
    const now = nowIso();
    const entries = Array.isArray(channelsInput)
      ? channelsInput.map((c) => [c?.platform, c?.channelSku ?? c?.channel_sku, c?.externalId ?? c?.external_id ?? ''])
      : Object.entries(channelsInput || {}).map(([platform, val]) => (
        typeof val === 'object' && val !== null
          ? [platform, val.channelSku ?? val.channel_sku ?? '', val.externalId ?? val.external_id ?? '']
          : [platform, val, '']
      ));

    await tx(async () => {
      for (const [platform, rawSku, rawExtId] of entries) {
        if (!PLATFORM_KEYS.includes(platform)) continue;
        const channelSku = String(rawSku || '').trim().slice(0, 80);
        const externalId = String(rawExtId || '').trim().slice(0, 120);
        if (!channelSku) {
          await q('DELETE FROM product_channel_links WHERE user_id = ? AND product_id = ? AND platform = ?')
            .run(userId, prod.id, platform);
          continue;
        }
        await q(`INSERT INTO product_channel_links (user_id, product_id, platform, channel_sku, external_id, sync_status, updated_at)
           VALUES (?, ?, ?, ?, ?, 'idle', ?)
           ON CONFLICT(user_id, product_id, platform) DO UPDATE SET
             channel_sku = excluded.channel_sku,
             external_id = COALESCE(NULLIF(excluded.external_id, ''), product_channel_links.external_id),
             updated_at = excluded.updated_at`)
          .run(userId, prod.id, platform, channelSku, externalId, now);
      }
    });
    return await getProductChannelLinks(userId, prod.id);
  }

  let immediateScheduled = false;
  function scheduleInventoryQueueProcess() {
    if (closed || immediateScheduled) return;
    immediateScheduled = true;
    setImmediate(() => {
      immediateScheduled = false;
      if (closed) return;
      processInventorySyncQueue({ limit: 25 }).catch(() => {});
    });
  }

  /**
   * جدولة دفع المخزون الفعّال (stock - safety_stock) إلى جميع القنوات المتصلة للمنتج مع منع التكرار
   */
  async function enqueueStockSyncForProduct(userId, productId, { excludePlatform = null, reason = '', force = false, autoProcess = true } = {}) {
    if (closed) return 0;
    const prod = await q('SELECT * FROM products WHERE id = ? AND user_id = ?').get(Number(productId), userId);
    if (!prod) return 0;
    if (!force && Number(prod.auto_push_stock) === 0) return 0;

    const publishedStock = Math.max(0, Math.floor(Number(prod.stock || 0)) - Math.max(0, Math.floor(Number(prod.safety_stock || 0))));
    const activeConns = await q(`SELECT platform FROM marketplace_connections
      WHERE user_id = ? AND enabled = 1 AND creds_enc <> ''`).all(userId);
    if (!activeConns.length) return 0;

    const links = await q('SELECT * FROM product_channel_links WHERE user_id = ? AND product_id = ?').all(userId, prod.id);
    const linkByPlatform = new Map(links.map((l) => [l.platform, l]));
    const marketSet = new Set(String(prod.markets || '').split('').filter(Boolean));
    for (const l of links) marketSet.add(l.platform);

    const now = nowIso();
    let queued = 0;

    for (const conn of activeConns) {
      const p = conn.platform;
      if (excludePlatform && p === excludePlatform) continue;
      if (!marketSet.has(p)) continue;

      const link = linkByPlatform.get(p);
      const channelSku = String(link?.channel_sku || prod.sku || '').trim();
      if (!channelSku) continue;

      if (!force && link && link.sync_status === 'synced' && link.last_pushed_stock === publishedStock) {
        continue;
      }

      // ضمان وجود رابط القناة لتتبع الحالة لحظيًا
      if (!link) {
        await q(`INSERT INTO product_channel_links (user_id, product_id, platform, channel_sku, external_id, sync_status, updated_at)
           VALUES (?, ?, ?, ?, '', 'pending', ?)
           ON CONFLICT(user_id, product_id, platform) DO UPDATE SET sync_status = 'pending', updated_at = excluded.updated_at`)
          .run(userId, prod.id, p, channelSku, now);
      } else {
        await q("UPDATE product_channel_links SET sync_status = 'pending', updated_at = ? WHERE id = ?").run(now, link.id);
      }

      // منع التكرار: تحديث المهمة المعلّقة إن وُجدت لنفس (user_id, product_id, platform)
      const pendingJob = await q(`SELECT id FROM inventory_sync_queue
        WHERE user_id = ? AND product_id = ? AND platform = ? AND status = 'pending'
        ORDER BY id DESC LIMIT 1`).get(userId, prod.id, p);

      if (pendingJob) {
        await q(`UPDATE inventory_sync_queue
           SET channel_sku = ?, desired_stock = ?, reason = ?, next_retry_at = ?, updated_at = ?
           WHERE id = ?`)
          .run(channelSku, publishedStock, String(reason || ''), now, now, pendingJob.id);
      } else {
        await q(`INSERT INTO inventory_sync_queue
           (user_id, product_id, platform, channel_sku, desired_stock, reason, status, attempts, next_retry_at, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, '', ?, ?)`)
          .run(userId, prod.id, p, channelSku, publishedStock, String(reason || ''), now, now, now);
      }
      queued++;
    }

    if (queued > 0 && autoProcess) {
      scheduleInventoryQueueProcess();
    }
    return queued;
  }

  /**
   * عامل الخلفية لطابور مزامنة المخزون (يدفع عبر adapter.pushInventory مع backoff أسي 15s / 60s / 300s / 900s)
   */
  async function processInventorySyncQueue({ limit = 25 } = {}) {
    if (closed || inventoryQueueRunning) {
      return { skipped: true, processed: 0, succeeded: 0, failed: 0, retrying: 0 };
    }
    inventoryQueueRunning = true;
    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    let retrying = 0;
    try {
      const now = nowIso();
      const staleBefore = new Date(Date.now() - 5 * 60_000).toISOString();
      await q(`UPDATE inventory_sync_queue
         SET status = 'pending', next_retry_at = ?, updated_at = ?
         WHERE status = 'processing' AND updated_at < ?`)
        .run(now, now, staleBefore);

      const jobs = await q(`SELECT isq.* FROM inventory_sync_queue isq
        JOIN users u ON u.id = isq.user_id
        WHERE isq.status = 'pending' AND isq.next_retry_at <= ?
          AND u.status = 'active' AND u.is_demo = 0
        ORDER BY isq.id ASC LIMIT ?`).all(now, Math.min(100, Math.max(1, Number(limit) || 25)));

      for (const job of jobs) {
        if (closed) break;
        const tsNow = nowIso();
        const claim = await q("UPDATE inventory_sync_queue SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'pending'")
          .run(tsNow, job.id);
        if (claim.changes !== 1) continue;
        processed++;
        const row = await q('SELECT * FROM marketplace_connections WHERE user_id = ? AND platform = ? AND enabled = 1').get(job.user_id, job.platform);
        const adapter = ADAPTERS[job.platform];

        if (!row || !row.creds_enc || !adapter || typeof adapter.pushInventory !== 'function') {
          const msg = 'لا يوجد اتصال API نشط لهذه المنصة';
          await q("UPDATE inventory_sync_queue SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .run(msg, tsNow, job.id);
          await q("UPDATE product_channel_links SET sync_status = 'error', last_error = ?, updated_at = ? WHERE user_id = ? AND product_id = ? AND platform = ?")
            .run(msg, tsNow, job.user_id, job.product_id, job.platform);
          failed++;
          continue;
        }

        try {
          const creds = resolveRowCreds(row, job.platform);
          const linkRow = await q('SELECT external_id FROM product_channel_links WHERE user_id = ? AND product_id = ? AND platform = ?')
            .get(job.user_id, job.product_id, job.platform);
          await adapter.pushInventory(
            creds,
            row.environment || 'production',
            {
              sku: job.channel_sku,
              quantity: Math.max(0, Math.floor(Number(job.desired_stock) || 0)),
              sellerId: creds.sellerId || '',
              marketplaceId: creds.marketplaceId || '',
              externalId: linkRow?.external_id || ''
            },
            guardedFetch,
            buildAdapterCtx(job.user_id, job.platform, {
              retryOpts: { ...retryOpts, maxRetries: 0 }
            })
          );

          const doneAt = nowIso();
          await q("UPDATE inventory_sync_queue SET status = 'done', last_error = '', updated_at = ? WHERE id = ?")
            .run(doneAt, job.id);
          await q(`INSERT INTO product_channel_links (user_id, product_id, platform, channel_sku, last_pushed_stock, last_pushed_at, sync_status, last_error, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'synced', '', ?)
             ON CONFLICT(user_id, product_id, platform) DO UPDATE SET
               last_pushed_stock = excluded.last_pushed_stock,
               last_pushed_at = excluded.last_pushed_at,
               sync_status = 'synced',
               last_error = '',
               updated_at = excluded.updated_at`)
            .run(job.user_id, job.product_id, job.platform, job.channel_sku, job.desired_stock, doneAt, doneAt);
          succeeded++;
        } catch (err) {
          const failAt = nowIso();
          const attempts = Number(job.attempts || 0) + 1;
          const errMsg = String(err?.message || 'فشل دفع تحديث المخزون للمنصة').slice(0, 300);
          const isRetryable = err?.retryable !== false;
          if (attempts >= 5 || !isRetryable) {
            await q("UPDATE inventory_sync_queue SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?")
              .run(attempts, errMsg, failAt, job.id);
            await q("UPDATE product_channel_links SET sync_status = 'error', last_error = ?, updated_at = ? WHERE user_id = ? AND product_id = ? AND platform = ?")
              .run(errMsg, failAt, job.user_id, job.product_id, job.platform);
            failed++;
          } else {
            const delaySec = INVENTORY_BACKOFF_SECONDS[Math.min(attempts - 1, INVENTORY_BACKOFF_SECONDS.length - 1)] || 900;
            const nextRetry = new Date(Date.now() + delaySec * 1000).toISOString();
            await q("UPDATE inventory_sync_queue SET status = 'pending', attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
              .run(attempts, nextRetry, errMsg, failAt, job.id);
            await q("UPDATE product_channel_links SET sync_status = 'pending', last_error = ?, updated_at = ? WHERE user_id = ? AND product_id = ? AND platform = ?")
              .run(errMsg, failAt, job.user_id, job.product_id, job.platform);
            retrying++;
          }
        }
      }
      return { skipped: false, processed, succeeded, failed, retrying };
    } finally {
      inventoryQueueRunning = false;
    }
  }

  async function getInventorySyncOverview(userId) {
    const since24h = new Date(Date.now() - 86400_000).toISOString();
    const pending = Number((await q("SELECT COUNT(*) AS n FROM inventory_sync_queue WHERE user_id = ? AND status IN ('pending','processing')").get(userId))?.n || 0);
    const synced24h = Number((await q("SELECT COUNT(*) AS n FROM inventory_sync_queue WHERE user_id = ? AND status = 'done' AND updated_at >= ?").get(userId, since24h))?.n || 0);
    const failed = Number((await q("SELECT COUNT(*) AS n FROM inventory_sync_queue WHERE user_id = ? AND status = 'failed'").get(userId))?.n || 0);

    const jobRows = await q(`SELECT q.*, p.name AS product_name, p.sku AS product_sku
      FROM inventory_sync_queue q
      LEFT JOIN products p ON p.id = q.product_id
      WHERE q.user_id = ?
      ORDER BY q.id DESC LIMIT 30`).all(userId);
    const jobs = jobRows.map((j) => ({
      id: j.id,
      productId: j.product_id,
      productName: j.product_name || '',
      productSku: j.product_sku || '',
      platform: j.platform,
      platformName: MARKETS[j.platform]?.name || j.platform,
      channelSku: j.channel_sku,
      desiredStock: j.desired_stock,
      reason: j.reason || '',
      status: j.status,
      attempts: j.attempts,
      nextRetryAt: j.next_retry_at,
      lastError: j.last_error || '',
      createdAt: j.created_at,
      updatedAt: j.updated_at
    }));

    const links = await getProductChannelLinks(userId);
    const byProduct = {};
    for (const l of links) {
      if (!byProduct[l.productId]) byProduct[l.productId] = {};
      byProduct[l.productId][l.platform] = {
        status: l.syncStatus === 'error' ? 'failed' : l.syncStatus,
        lastStock: l.lastPushedStock,
        lastPushedAt: l.lastPushedAt,
        lastError: l.lastError
      };
    }
    return { summary: { pending, synced24h, failed }, counts: { pending, synced24h, failed }, byProduct, jobs, links };
  }

  async function retryInventorySyncJob(userId, jobId) {
    const job = await q('SELECT * FROM inventory_sync_queue WHERE id = ? AND user_id = ?').get(Number(jobId) || 0, userId);
    if (!job) throw new HttpError(404, 'مهمة مزامنة المخزون غير موجودة');
    const now = nowIso();
    await q("UPDATE inventory_sync_queue SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = '', updated_at = ? WHERE id = ?")
      .run(now, now, job.id);
    await q("UPDATE product_channel_links SET sync_status = 'pending', last_error = '', updated_at = ? WHERE user_id = ? AND product_id = ? AND platform = ?")
      .run(now, userId, job.product_id, job.platform);
    scheduleInventoryQueueProcess();
    return await q('SELECT * FROM inventory_sync_queue WHERE id = ?').get(job.id);
  }

  async function pushAllApprovedInventory(userId) {
    const prods = await q("SELECT id FROM products WHERE user_id = ? AND approval_status = 'approved'").all(userId);
    let queued = 0;
    for (const p of prods) {
      queued += await enqueueStockSyncForProduct(userId, p.id, { force: true, reason: 'manual_push_all', autoProcess: false });
    }
    if (queued > 0) scheduleInventoryQueueProcess();
    return { queued, productsScanned: prods.length };
  }

  // ── Task 2: Real Marketplace Settlement Fee Pull (Amazon Finances API) ──

  async function syncFinances(userId, platform, sinceIso = null) {
    if (!PLATFORM_KEYS.includes(platform)) throw bad('منصة غير مدعومة');
    const row = await getRow(userId, platform);
    if (!row || !row.creds_enc) {
      throw bad(`أضف بيانات API الخاصة بمنصة ${MARKETS[platform]?.name || platform} أولًا.`);
    }
    const adapter = ADAPTERS[platform];
    if (!adapter || typeof adapter.syncFinances !== 'function') {
      throw bad('سحب التسويات المالية التلقائي عبر API متاح حاليًا لأمازون مصر؛ يمكنك رفع ملف تسويات نون وجوميا عبر استيراد CSV.');
    }
    const creds = resolveRowCreds(row, platform);
    const pulled = await adapter.syncFinances(creds, row.environment || 'production', sinceIso, guardedFetch, buildAdapterCtx(userId, platform));

    const now = nowIso();
    const summary = await tx(async () => {
      let settledOrders = 0;
      let feeLinesInserted = 0;
      let unmatchedRefs = 0;

      for (const entry of pulled.orders || []) {
        const order = await q('SELECT id, status FROM orders WHERE user_id = ? AND market = ? AND external_ref = ?')
          .get(userId, platform, entry.externalRef);
        if (!order) {
          unmatchedRefs++;
          continue;
        }
        // استبدال بنود التسوية السابقة لهذا الطلب لمنع التكرار (Idempotent)
        await q('DELETE FROM order_fee_lines WHERE user_id = ? AND order_id = ?').run(userId, order.id);

        let marketFees = 0;
        let adFees = 0;
        let otherFees = 0;
        let returnShipFee = 0;

        for (const fl of entry.feeLines || []) {
          await q(`INSERT INTO order_fee_lines (user_id, order_id, external_ref, market, fee_code, fee_label, amount, vat_amount, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(userId, order.id, entry.externalRef, platform, fl.feeCode, fl.feeLabel, round2(fl.amount), round2(fl.vatAmount || 0), now);
          feeLinesInserted++;

          if (fl.category === 'ad') adFees += Number(fl.amount || 0);
          else if (fl.category === 'other') otherFees += Number(fl.amount || 0);
          else if (fl.feeCode === 'ReturnShippingFee') returnShipFee += Number(fl.amount || 0);
          else marketFees += Number(fl.amount || 0);
        }

        await q(`UPDATE orders
           SET actual_market_fees = ?,
               ad_fee_alloc = ?,
               other_platform_fees = ?,
               return_ship_fee = CASE WHEN ? > 0.0 THEN ? ELSE return_ship_fee END,
               fees_source = 'api_settled',
               financial_settled_at = ?
           WHERE id = ?`)
          .run(round2(marketFees), round2(adFees), round2(otherFees), round2(returnShipFee), round2(returnShipFee), now, order.id);
        settledOrders++;
      }

      return { settledOrders, feeLinesInserted, unmatchedRefs };
    });

    return { ok: true, platform, ...summary };
  }

  function stop() {
    closed = true;
  }

  return {
    PLATFORM_KEYS,
    PLATFORM_SCHEMAS,
    listForUser,
    listSyncRuns,
    saveConnection,
    deleteConnection,
    testConnection,
    syncPlatform,
    syncAllActiveConnections,
    enqueueStockPush,
    processSyncOutbox,
    listOutbox,
    getProductChannelLinks,
    setProductChannelLinks,
    enqueueStockSyncForProduct,
    processInventorySyncQueue,
    getInventorySyncOverview,
    retryInventorySyncJob,
    pushAllApprovedInventory,
    syncFinances,
    stop
  };
}

module.exports = {
  PLATFORM_KEYS,
  PLATFORM_SCHEMAS,
  PLATFORM_SOURCE,
  normalizeMarketplaceStatus,
  parseTsv,
  getSetCookies,
  safeIsoDate,
  isPrivateOrReservedIp,
  isPrivateIp: isPrivateOrReservedIp,
  assertSafeExternalUrl,
  validateConnectorBaseUrl,
  assertSafeExternalUrlWithDns,
  assertSafeResolvedUrl: assertSafeExternalUrlWithDns,
  resolveAndVerifyPublicAddress,
  safeTrackingUrl,
  createGuardedFetch,
  pinnedHttpsRequest,
  callJson,
  callRaw,
  callWithRetry,
  maskSecret,
  maskCredentials,
  validateAndMergeCredentials,
  createConnectors
};
