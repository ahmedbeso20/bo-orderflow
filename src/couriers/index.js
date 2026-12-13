'use strict';
// بنية موصّلات شركات الشحن الحقيقية (Bosta API و Aramex API) بنفس أسلوب src/connectors/
// تدعم حفظ مفاتيح API مشفّرة بـ AES-256-GCM، اختبار الاتصال، إنشاء بوالص الشحن (AWB)، وتتبع حالة الشحنة تلقائيًا.

const { HttpError, bad, nowIso, parseJson } = require('../util');
const { COD } = require('../domain');
const { restoreFifoBatches } = require('../profit-engine');
const {
  validateConnectorBaseUrl,
  createGuardedFetch,
  safeTrackingUrl,
  callJson,
  callWithRetry,
  maskSecret
} = require('../connectors');

const COURIER_KEYS = ['bosta', 'aramex', 'mylerz'];
const COURIER_ALLOWED_DOMAINS = Object.freeze({
  bosta: Object.freeze(['bosta.co']),
  // Default Aramex ShippingAPI.V2 hosts live under *.aramex.net (ws.aramex.net / ws.sbx.aramex.net)
  aramex: Object.freeze(['aramex.com', 'aramex.net']),
  mylerz: Object.freeze(['mylerz.net', 'mylerz.com'])
});
const MYLERZ_TOKEN_CACHE_MAX = 500;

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
 * توحيد نص حالة الشحنة الوارد من شركات الشحن إلى حالة الطلب في OrderFlow (1=تم الشحن، 2=تم التسليم، 3=مرتجع)
 * يفحص حالات الفشل/عدم التسليم/المرتجع/الإلغاء (وكذلك الخروج للتسليم) قبل مطابقة deliver لتفادي تصنيف Undelivered كمُسلَّم.
 */
function mapCourierStatusText(statusText) {
  const s = String(statusText || '').trim();
  if (!s) return null;
  if (/undeliver|not[\s_-]*deliver|failed[\s_-]*deliver|delivery[\s_-]*(fail|reject|attempt|cancel|return)|return|rto|reject|terminat|cancel|مرتجع|ملغي|فشل التسليم|لم يتم التسليم/i.test(s)) {
    return 3;
  }
  if (/out[\s_-]*for[\s_-]*deliver/i.test(s)) {
    return 1;
  }
  if (/\bdeliver|تم التسليم/i.test(s)) {
    return 2;
  }
  if (/picked|transit|out for|dispatch|ship|hub/i.test(s)) {
    return 1;
  }
  return null;
}

const COURIER_SCHEMAS = Object.freeze({
  bosta: {
    key: 'bosta',
    name: 'بوسطة (Bosta API v2)',
    label: 'بوسطة',
    docsHint: 'احصل على مفتاح API من لوحة بوسطة للأعمال ← Settings ← Integrations ← API Key.',
    defaultBaseUrl: 'https://app.bosta.co/api/v2',
    sandboxBaseUrl: 'https://stg-app.bosta.co/api/v2',
    fields: [
      { name: 'apiKey', label: 'مفتاح API لبوسطة (API Key)', placeholder: 'أدخل Bosta API Key', required: true, secret: true },
      { name: 'businessLocationId', label: 'معرّف موقع الاستلام (Pickup Location ID — اختياري)', placeholder: 'اختياري', required: false, secret: false },
      { name: 'baseUrl', label: 'رابط Bosta API (اختياري)', placeholder: 'https://app.bosta.co/api/v2', defaultValue: 'https://app.bosta.co/api/v2', required: false, secret: false, isUrl: true }
    ]
  },
  aramex: {
    key: 'aramex',
    name: 'أرامكس (Aramex Shipping API)',
    label: 'أرامكس',
    docsHint: 'أدخل بيانات حساب أرامكس للأعمال (Account Number / Pin / Username / Password) لإصدار بوالص AWB وتتبع الشحنات.',
    defaultBaseUrl: 'https://ws.aramex.net/ShippingAPI.V2',
    sandboxBaseUrl: 'https://ws.sbx.aramex.net/ShippingAPI.V2',
    fields: [
      { name: 'accountNumber', label: 'رقم الحساب (Account Number)', placeholder: 'مثال: 20016', required: true, secret: false },
      { name: 'accountPin', label: 'الرمز السري للحساب (Account Pin)', placeholder: 'أدخل Account Pin', required: true, secret: true },
      { name: 'userName', label: 'اسم المستخدم (Username)', placeholder: 'shipping@store.eg', required: true, secret: false },
      { name: 'password', label: 'كلمة المرور (Password)', placeholder: 'أدخل Aramex API Password', required: true, secret: true },
      { name: 'accountEntity', label: 'كود الفرع (Entity)', placeholder: 'CAI', defaultValue: 'CAI', required: false, secret: false },
      { name: 'accountCountryCode', label: 'كود الدولة', placeholder: 'EG', defaultValue: 'EG', required: false, secret: false },
      { name: 'baseUrl', label: 'رابط Aramex API (اختياري)', placeholder: 'https://ws.aramex.net/ShippingAPI.V2', defaultValue: 'https://ws.aramex.net/ShippingAPI.V2', required: false, secret: false, isUrl: true }
    ]
  },
  mylerz: {
    key: 'mylerz',
    name: 'مايلرز (Mylerz Integration API)',
    label: 'مايلرز',
    docsHint: 'أدخل بيانات حساب Mylerz Merchant Portal (اسم المستخدم وكلمة المرور واسم المخزن) لإصدار البوالص وتتبعها.',
    defaultBaseUrl: 'https://integration.mylerz.net',
    sandboxBaseUrl: 'https://integration.test.mylerz.net',
    fields: [
      { name: 'userName', label: 'اسم المستخدم (Username)', placeholder: 'merchant@store.eg', required: true, secret: false },
      { name: 'password', label: 'كلمة المرور (Password)', placeholder: 'أدخل Mylerz Password', required: true, secret: true },
      { name: 'warehouseName', label: 'اسم المخزن (Warehouse Name)', placeholder: 'Main Warehouse', defaultValue: 'Main', required: false, secret: false },
      { name: 'baseUrl', label: 'رابط Mylerz API (اختياري)', placeholder: 'https://integration.mylerz.net', defaultValue: 'https://integration.mylerz.net', required: false, secret: false, isUrl: true }
    ]
  }
});

function maskCourierCredentials(courier, rawCreds = {}) {
  const schema = COURIER_SCHEMAS[courier];
  if (!schema) return {};
  const out = {};
  for (const f of schema.fields) {
    const val = String(rawCreds[f.name] ?? '').trim();
    out[f.name] = f.secret
      ? { configured: Boolean(val), masked: maskSecret(val) }
      : (val || f.defaultValue || '');
  }
  return out;
}

function validateAndMergeCourierCredentials(courier, inputCreds = {}, existingCreds = {}, opts = {}) {
  const schema = COURIER_SCHEMAS[courier];
  if (!schema) throw bad('شركة شحن غير مدعومة');
  if (!inputCreds || typeof inputCreds !== 'object' || Array.isArray(inputCreds)) {
    throw bad('بيانات ربط شركة الشحن غير صالحة');
  }
  const existing = existingCreds && typeof existingCreds === 'object' ? existingCreds : {};
  const allowedDomains = COURIER_ALLOWED_DOMAINS[courier] || null;
  const baseField = schema.fields.find((f) => f.name === 'baseUrl');
  const prevBase = normalizeBaseForCompare(existing.baseUrl);
  let nextBase = '';
  if (baseField) {
    const rawNextBase = inputCreds.baseUrl !== undefined && inputCreds.baseUrl !== null
      ? String(inputCreds.baseUrl).trim()
      : '';
    const candidateBase = rawNextBase || baseField.defaultValue || '';
    if (candidateBase.length > 2000) throw bad(`${baseField.label}: القيمة طويلة جدًا`);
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

  const merged = {};
  for (const f of schema.fields) {
    let val = inputCreds[f.name] !== undefined && inputCreds[f.name] !== null ? String(inputCreds[f.name]).trim() : '';
    if (f.secret) {
      if (baseUrlChanged) {
        if (!val && f.required && existing[f.name]) {
          throw new HttpError(400, `لا يمكن إعادة استخدام "${f.label}" المحفوظ عند تغيير رابط الـ API؛ يرجى إعادة إدخال بيانات المصادقة صراحةً.`);
        }
      } else if (!val && existing[f.name]) {
        val = String(existing[f.name]).trim();
      }
    }
    if (!val && f.defaultValue) val = f.defaultValue;
    if (val.length > 2000) throw bad(`${f.label}: القيمة طويلة جدًا`);
    if (f.isUrl && val) {
      val = validateConnectorBaseUrl(val, f.label, { allowedDomains, ...opts });
    }
    if (f.required && !val) throw bad(`حقل "${f.label}" مطلوب لإتمام الربط مع ${schema.name}`);
    merged[f.name] = val;
  }
  return merged;
}

const ADAPTERS = {
  /**
   * 1. Bosta Egypt — Bosta Delivery API v2
   * Docs: https://docs.bosta.co/
   * Auth: Authorization header containing Bosta API Key
   */
  bosta: {
    base(creds, env, ctx = {}) {
      return validateConnectorBaseUrl(
        creds.baseUrl || (env === 'sandbox' ? COURIER_SCHEMAS.bosta.sandboxBaseUrl : COURIER_SCHEMAS.bosta.defaultBaseUrl),
        'رابط Bosta API',
        { allowedDomains: COURIER_ALLOWED_DOMAINS.bosta, cfg: ctx.cfg }
      );
    },
    headers(creds) {
      return { authorization: creds.apiKey, 'content-type': 'application/json', accept: 'application/json' };
    },
    async test(creds, env, fetchFn, ctx = {}) {
      const res = await callWithRetry(() => callJson(fetchFn, `${this.base(creds, env, ctx)}/pickup-locations`, { headers: this.headers(creds) }));
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new HttpError(400, 'مفتاح Bosta API غير صحيح أو غير مخوّل (HTTP ' + res.status + ')');
        throw new HttpError(400, `فشل الاتصال بـ Bosta API (HTTP ${res.status})`);
      }
      return { ok: true, message: 'تم التحقق من اتصال Bosta API بنجاح.' };
    },
    async createAwb(creds, env, order, store, fetchFn, ctx = {}) {
      const parts = String(order.customer || 'عميل').trim().split(/\s+/);
      const firstName = parts[0] || 'عميل';
      const lastName = parts.slice(1).join(' ') || '.';
      const payload = {
        type: 10,
        specs: { packageType: 'Parcel', size: 'MEDIUM', packageDetails: { itemsCount: 1, description: String(order.items || `طلب #${order.no}`).slice(0, 120) } },
        notes: `OrderFlow #${order.no}`,
        cod: order.pay === COD ? Number(order.total || 0) : 0,
        dropOffAddress: {
          city: order.gov || 'Cairo',
          firstLine: order.address || order.gov || 'العنوان غير محدد'
        },
        receiver: { firstName, lastName, phone: order.phone || '01000000000' },
        businessReference: `OF-${order.no}`,
        ...(creds.businessLocationId ? { pickupAddress: { businessLocationId: creds.businessLocationId } } : {})
      };
      const res = await callJson(fetchFn, `${this.base(creds, env, ctx)}/deliveries`, {
        method: 'POST',
        headers: this.headers(creds),
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new HttpError(400, `فشل إنشاء بوليصة بوسطة: ${res.data?.message || `HTTP ${res.status}`}`);
      const awbNumber = String(res.data?.trackingNumber || res.data?.data?.trackingNumber || res.data?._id || '').trim();
      if (!awbNumber) throw new HttpError(502, 'لم تُرجع بوابة بوسطة رقم بوليصة (trackingNumber)');
      return {
        awbNumber,
        trackingUrl: `https://bosta.co/tracking-shipment/?track_num=${encodeURIComponent(awbNumber)}`,
        courierStatus: String(res.data?.state?.value || res.data?.state || 'created'),
        raw: res.data
      };
    },
    async track(creds, env, awbNumber, fetchFn, ctx = {}) {
      const res = await callJson(fetchFn, `${this.base(creds, env, ctx)}/deliveries/business/${encodeURIComponent(awbNumber)}`, {
        headers: this.headers(creds)
      });
      if (!res.ok) throw new HttpError(400, `فشل تتبع شحنة بوسطة: ${res.data?.message || `HTTP ${res.status}`}`);
      const statusText = String(res.data?.state?.value || res.data?.CurrentStatus?.state || res.data?.state || 'in_transit');
      const mappedOrderStatus = mapCourierStatusText(statusText);
      return { awbNumber, courierStatus: statusText, mappedOrderStatus, raw: res.data };
    }
  },

  /**
   * 2. Aramex — Shipping & Tracking JSON API v2
   * Docs: https://www.aramex.com/developers/
   * Auth: ClientInfo JSON body (AccountNumber, AccountPin, UserName, Password, Entity, CountryCode)
   */
  aramex: {
    base(creds, env, ctx = {}) {
      return validateConnectorBaseUrl(
        creds.baseUrl || (env === 'sandbox' ? COURIER_SCHEMAS.aramex.sandboxBaseUrl : COURIER_SCHEMAS.aramex.defaultBaseUrl),
        'رابط Aramex API',
        { allowedDomains: COURIER_ALLOWED_DOMAINS.aramex, cfg: ctx.cfg }
      );
    },
    clientInfo(creds) {
      return {
        UserName: creds.userName,
        Password: creds.password,
        Version: 'v1.0',
        AccountNumber: creds.accountNumber,
        AccountPin: creds.accountPin,
        AccountEntity: creds.accountEntity || 'CAI',
        AccountCountryCode: creds.accountCountryCode || 'EG'
      };
    },
    async test(creds, env, fetchFn, ctx = {}) {
      const res = await callWithRetry(() => callJson(fetchFn, `${this.base(creds, env, ctx)}/Tracking/Service_1_0.svc/json/TrackShipments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ClientInfo: this.clientInfo(creds), Shipments: ['0000000000'] })
      }));
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new HttpError(400, 'بيانات حساب أرامكس غير صحيحة أو غير مخوّلة (HTTP ' + res.status + ')');
        throw new HttpError(400, `فشل الاتصال بـ Aramex API (HTTP ${res.status})`);
      }
      if (res.data?.HasErrors && Array.isArray(res.data?.Notifications)) {
        const authErr = res.data.Notifications.find((n) => /auth|credential|account|pin|password/i.test(String(n.Message || n.Code || '')));
        if (authErr) throw new HttpError(400, `بيانات حساب أرامكس غير صحيحة: ${authErr.Message || authErr.Code}`);
      }
      return { ok: true, message: `تم التحقق من اتصال Aramex API (#${creds.accountNumber}) بنجاح.` };
    },
    async createAwb(creds, env, order, store, fetchFn, ctx = {}) {
      const payload = {
        ClientInfo: this.clientInfo(creds),
        LabelInfo: { ReportID: 9201, ReportType: 'URL' },
        Shipments: [{
          Reference1: `OF-${order.no}`,
          Shipper: {
            AccountNumber: creds.accountNumber,
            PartyAddress: { Line1: store.store_name || 'OrderFlow Store', City: 'Cairo', CountryCode: creds.accountCountryCode || 'EG' },
            Contact: { PersonName: store.store_name || 'Merchant', CompanyName: store.store_name || 'Merchant', PhoneNumber1: store.phone || '01000000000' }
          },
          Consignee: {
            PartyAddress: { Line1: order.address || order.gov || 'Egypt', City: order.gov || 'Cairo', CountryCode: creds.accountCountryCode || 'EG' },
            Contact: { PersonName: order.customer || 'Customer', CompanyName: order.customer || 'Customer', PhoneNumber1: order.phone || '01000000000' }
          },
          Details: {
            NumberOfPieces: 1,
            ActualWeight: { Unit: 'KG', Value: 1 },
            ProductGroup: 'DOM',
            ProductType: 'ONP',
            PaymentType: 'P',
            CashOnDeliveryAmount: order.pay === COD ? { CurrencyCode: 'EGP', Value: Number(order.total || 0) } : null,
            DescriptionOfGoods: String(order.items || `Order #${order.no}`).slice(0, 120)
          }
        }]
      };
      const res = await callJson(fetchFn, `${this.base(creds, env, ctx)}/Shipping/Service_1_0.svc/json/CreateShipments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok || res.data?.HasErrors) {
        const msg = res.data?.Notifications?.[0]?.Message || res.data?.Shipments?.[0]?.Notifications?.[0]?.Message || `HTTP ${res.status}`;
        throw new HttpError(400, `فشل إنشاء بوليصة أرامكس: ${msg}`);
      }
      const ship = res.data?.Shipments?.[0] || {};
      const awbNumber = String(ship.ID || res.data?.ID || '').trim();
      if (!awbNumber) throw new HttpError(502, 'لم تُرجع بوابة أرامكس رقم بوليصة (AWB ID)');
      return {
        awbNumber,
        trackingUrl: safeTrackingUrl(ship.ShipmentLabel?.LabelURL) || `https://www.aramex.com/track/results?ShipmentNumber=${encodeURIComponent(awbNumber)}`,
        courierStatus: 'created',
        raw: res.data
      };
    },
    async track(creds, env, awbNumber, fetchFn, ctx = {}) {
      const res = await callJson(fetchFn, `${this.base(creds, env, ctx)}/Tracking/Service_1_0.svc/json/TrackShipments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ClientInfo: this.clientInfo(creds), Shipments: [awbNumber], GetLastTrackingUpdateOnly: true })
      });
      if (!res.ok) throw new HttpError(400, `فشل تتبع شحنة أرامكس (HTTP ${res.status})`);
      const tr = res.data?.TrackingResults?.[0]?.Value?.[0] || {};
      const statusText = String(tr.UpdateDescription || tr.UpdateCode || 'in_transit');
      const mappedOrderStatus = mapCourierStatusText(statusText);
      return { awbNumber, courierStatus: statusText, mappedOrderStatus, raw: res.data };
    }
  },

  /**
   * 3. Mylerz Egypt — Integration API
   * Auth: POST /token (grant_type=password) -> Bearer access_token
   */
  mylerz: {
    base(creds, env, ctx = {}) {
      return validateConnectorBaseUrl(
        creds.baseUrl || (env === 'sandbox' ? COURIER_SCHEMAS.mylerz.sandboxBaseUrl : COURIER_SCHEMAS.mylerz.defaultBaseUrl),
        'رابط Mylerz API',
        { allowedDomains: COURIER_ALLOWED_DOMAINS.mylerz, cfg: ctx.cfg }
      );
    },
    tokenCacheKey(userId, baseUrl, userName) {
      return `${userId || 0}:${baseUrl}:${String(userName || '').trim()}`;
    },
    async getToken(creds, env, fetchFn, ctx = {}) {
      const baseUrl = this.base(creds, env, ctx);
      const cache = ctx.tokenCache instanceof Map ? ctx.tokenCache : null;
      const cacheKey = this.tokenCacheKey(ctx.userId, baseUrl, creds.userName);
      if (cache && !ctx.forceRefresh) {
        const cached = cache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          return { token: cached.token, baseUrl, cacheKey };
        }
        if (cached) cache.delete(cacheKey);
      }
      const form = new URLSearchParams({
        grant_type: 'password',
        username: creds.userName,
        password: creds.password
      });
      const res = await callWithRetry(() => callJson(fetchFn, `${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString()
      }));
      if (!res.ok || !res.data?.access_token) {
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          throw new HttpError(400, `بيانات حساب مايلرز غير صحيحة (HTTP ${res.status})`);
        }
        throw new HttpError(400, `فشل الاتصال بـ Mylerz API (HTTP ${res.status})`);
      }
      const rawExpires = Number(res.data.expires_in);
      const ttlSec = Number.isFinite(rawExpires) && rawExpires > 0
        ? Math.max(0, rawExpires - 60)
        : 3540;
      if (cache && ttlSec > 0) {
        if (!cache.has(cacheKey) && cache.size >= MYLERZ_TOKEN_CACHE_MAX) {
          const nowMs = Date.now();
          for (const [k, v] of cache.entries()) {
            if (!v || v.expiresAt <= nowMs) cache.delete(k);
          }
          if (cache.size >= MYLERZ_TOKEN_CACHE_MAX) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey !== undefined) cache.delete(oldestKey);
          }
        }
        cache.delete(cacheKey);
        cache.set(cacheKey, { token: res.data.access_token, expiresAt: Date.now() + ttlSec * 1000 });
      }
      return { token: res.data.access_token, baseUrl, cacheKey };
    },
    async test(creds, env, fetchFn, ctx = {}) {
      await this.getToken(creds, env, fetchFn, { ...ctx, forceRefresh: true });
      return { ok: true, message: `تم التحقق من اتصال Mylerz API (${creds.userName}) بنجاح.` };
    },
    async createAwb(creds, env, order, _store, fetchFn, ctx = {}) {
      const { token, baseUrl, cacheKey } = await this.getToken(creds, env, fetchFn, ctx);
      const payload = [{
        Package_Serial: 1,
        Description: String(order.items || `Order #${order.no}`).slice(0, 120),
        Total_Weight: 1,
        Service_Type: 'DTD',
        Service: 'ND',
        Service_Category: 'DELIVERY',
        Payment_Type: order.pay === COD ? 'COD' : 'PP',
        COD_Value: order.pay === COD ? Number(order.total || 0) : 0,
        Customer_Name: order.customer || 'Customer',
        Mobile_No: order.phone || '01000000000',
        Street: order.address || order.gov || 'Cairo',
        City: order.gov || 'Cairo',
        ReferenceNumber: `OF-${order.no}`,
        WarehouseName: creds.warehouseName || 'Main'
      }];
      const res = await callJson(fetchFn, `${baseUrl}/api/orders/addorders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.status === 401 && ctx.tokenCache instanceof Map) ctx.tokenCache.delete(cacheKey);
      if (!res.ok || res.data?.IsErrorState) {
        throw new HttpError(400, `فشل إنشاء بوليصة مايلرز: ${res.data?.ErrorDescription || `HTTP ${res.status}`}`);
      }
      const pkg = res.data?.Value?.Packages?.[0] || res.data?.Packages?.[0] || res.data || {};
      const awbNumber = String(pkg.BarCode || pkg.Barcode || pkg.barcode || pkg.awbNumber || '').trim();
      if (!awbNumber) throw new HttpError(502, 'لم تُرجع بوابة مايلرز رقم بوليصة (BarCode)');
      return {
        awbNumber,
        trackingUrl: `https://www.mylerz.com/track-shipment?barcode=${encodeURIComponent(awbNumber)}`,
        courierStatus: String(pkg.Status || 'created'),
        raw: res.data
      };
    },
    async track(creds, env, awbNumber, fetchFn, ctx = {}) {
      const { token, baseUrl, cacheKey } = await this.getToken(creds, env, fetchFn, ctx);
      const res = await callJson(fetchFn, `${baseUrl}/api/packages/GetPackageDetails?barcode=${encodeURIComponent(awbNumber)}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' }
      });
      if (res.status === 401 && ctx.tokenCache instanceof Map) ctx.tokenCache.delete(cacheKey);
      if (!res.ok) throw new HttpError(400, `فشل تتبع شحنة مايلرز (HTTP ${res.status})`);
      const val = res.data?.Value || res.data || {};
      const statusText = String(val.Status || val.StatusAr || val.PackageStatus || 'in_transit');
      const mappedOrderStatus = mapCourierStatusText(statusText);
      return { awbNumber, courierStatus: statusText, mappedOrderStatus, raw: res.data };
    }
  }
};

function createCouriers(app) {
  const { q, tx, cfg, cipher } = app;
  const runTx = typeof tx === 'function' ? tx : async (fn) => fn();
  const guardedFetch = createGuardedFetch(cfg.fetch, cfg.dnsLookup, 'رابط شركة الشحن');
  const mylerzTokenCache = new Map();

  function clearMylerzTokensForUser(userId) {
    const prefix = `${userId || 0}:`;
    for (const k of mylerzTokenCache.keys()) {
      if (k.startsWith(prefix)) mylerzTokenCache.delete(k);
    }
  }

  function decryptCreds(row) {
    if (!row || !row.creds_enc) return {};
    try { return parseJson(cipher.decrypt(row.creds_enc), {}); } catch { return {}; }
  }

  function formatRow(courier, row) {
    const schema = COURIER_SCHEMAS[courier];
    if (!row) {
      return {
        courier, name: schema.name, label: schema.label, configured: false, enabled: false,
        environment: 'production', status: 'disconnected', credentials: maskCourierCredentials(courier, {}),
        lastTestedAt: null, lastError: ''
      };
    }
    const raw = decryptCreds(row);
    const hasReq = schema.fields.filter((f) => f.required).every((f) => Boolean(raw[f.name]));
    return {
      courier, name: schema.name, label: schema.label, configured: hasReq, enabled: Boolean(row.enabled),
      environment: row.environment || 'production', status: row.status || (hasReq ? 'configured' : 'disconnected'),
      credentials: maskCourierCredentials(courier, raw),
      lastTestedAt: row.last_tested_at || null, lastError: row.last_error || ''
    };
  }

  const getRow = async (userId, courier) => {
    if (!COURIER_KEYS.includes(courier)) throw bad('شركة شحن غير مدعومة');
    return await q('SELECT * FROM courier_connections WHERE user_id = ? AND courier = ?').get(userId, courier);
  };

  const listForUser = async (userId) => {
    const rows = await q('SELECT * FROM courier_connections WHERE user_id = ?').all(userId);
    const map = new Map(rows.map((r) => [r.courier, r]));
    return COURIER_KEYS.map((k) => formatRow(k, map.get(k)));
  };

  async function saveConnection(userId, courier, { credentials, environment = 'production', enabled = true }) {
    if (!COURIER_KEYS.includes(courier)) throw bad('شركة شحن غير مدعومة');
    const env = environment === 'sandbox' ? 'sandbox' : 'production';
    const existing = await getRow(userId, courier);
    const merged = validateAndMergeCourierCredentials(courier, credentials, decryptCreds(existing), { cfg });
    const enc = cipher.encrypt(JSON.stringify(merged));
    const now = nowIso();
    if (courier === 'mylerz') clearMylerzTokensForUser(userId);
    if (existing) {
      await q("UPDATE courier_connections SET enabled = ?, environment = ?, creds_enc = ?, status = 'configured', last_error = '', updated_at = ? WHERE user_id = ? AND courier = ?")
        .run(enabled ? 1 : 0, env, enc, now, userId, courier);
    } else {
      await q("INSERT INTO courier_connections (user_id, courier, enabled, environment, creds_enc, status, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'configured', '', ?, ?)")
        .run(userId, courier, enabled ? 1 : 0, env, enc, now, now);
    }
    return formatRow(courier, await getRow(userId, courier));
  }

  async function deleteConnection(userId, courier) {
    if (!COURIER_KEYS.includes(courier)) throw bad('شركة شحن غير مدعومة');
    if (courier === 'mylerz') clearMylerzTokensForUser(userId);
    await q('DELETE FROM courier_connections WHERE user_id = ? AND courier = ?').run(userId, courier);
    return formatRow(courier, null);
  }

  async function testConnection(userId, courier) {
    const row = await getRow(userId, courier);
    if (!row || !row.creds_enc) throw bad(`أضف بيانات API الخاصة بشركة ${COURIER_SCHEMAS[courier]?.label || courier} أولًا.`);
    const creds = decryptCreds(row);
    const now = nowIso();
    try {
      const res = await ADAPTERS[courier].test(creds, row.environment || 'production', guardedFetch, {
        userId,
        tokenCache: mylerzTokenCache,
        cfg
      });
      await q("UPDATE courier_connections SET status = 'connected', last_tested_at = ?, last_error = '', updated_at = ? WHERE user_id = ? AND courier = ?")
        .run(now, now, userId, courier);
      return { ok: true, message: res.message, connection: formatRow(courier, await getRow(userId, courier)) };
    } catch (err) {
      const msg = String(err?.message || 'فشل الاتصال بشركة الشحن').slice(0, 300);
      await q("UPDATE courier_connections SET status = 'error', last_tested_at = ?, last_error = ?, updated_at = ? WHERE user_id = ? AND courier = ?")
        .run(now, msg, now, userId, courier);
      return { ok: false, message: msg, connection: formatRow(courier, await getRow(userId, courier)) };
    }
  }

  const inferCourierKey = (order, explicitKey) => {
    if (explicitKey && COURIER_KEYS.includes(explicitKey)) return explicitKey;
    if (order.courier === 'أرامكس') return 'aramex';
    if (order.courier === 'مايلرز') return 'mylerz';
    return 'bosta';
  };

  async function createAwb(user, order, courierKey) {
    const existingAwb = String(order?.awb_number || '').trim();
    if (existingAwb) {
      throw new HttpError(409, `تم إصدار بوليصة شحن لهذا الطلب بالفعل (${existingAwb}).`);
    }
    const orderStatus = Number(order?.status);
    if (order?.approval_status === 'rejected' || orderStatus === 2 || orderStatus === 3 || orderStatus === 4) {
      throw new HttpError(409, 'لا يمكن إصدار بوليصة شحن لطلب مرفوض أو مسلّم أو مرتجع أو ملغي.');
    }
    const key = inferCourierKey(order, courierKey);
    const row = await getRow(user.id, key);
    if (!row || !row.creds_enc) {
      throw bad(`اربط مفاتيح API لشركة ${COURIER_SCHEMAS[key]?.label || key} أولًا من شاشة الشحن لإصدار بوليصة حقيقية.`);
    }
    if (Number(row.enabled) !== 1) {
      throw new HttpError(400, `تكامل شركة ${COURIER_SCHEMAS[key]?.label || key} معطّل حاليًا؛ فعّله أولًا قبل إصدار البوليصة.`);
    }
    const creds = decryptCreds(row);
    const res = await ADAPTERS[key].createAwb(creds, row.environment || 'production', order, user, guardedFetch, {
      userId: user.id,
      tokenCache: mylerzTokenCache,
      cfg
    });
    const upd = await q(`UPDATE orders
      SET awb_number = ?, tracking_url = ?, courier_status = ?, status = CASE WHEN status = 0 THEN 1 ELSE status END
      WHERE id = ? AND user_id = ? AND COALESCE(awb_number, '') = '' AND COALESCE(approval_status, '') <> 'rejected' AND status IN (0, 1)`)
      .run(res.awbNumber, res.trackingUrl || '', res.courierStatus || 'created', order.id, user.id);
    if (upd.changes !== 1) {
      throw new HttpError(409, 'تعذّر حفظ البوليصة لأن حالة الطلب تغيّرت أو تم إصدار بوليصة له بالتوازي.');
    }
    return res;
  }

  async function trackShipment(user, order, courierKey) {
    if (!order.awb_number) throw bad('لا يوجد رقم بوليصة (AWB) مسجّل لهذا الطلب بعد.');
    const key = inferCourierKey(order, courierKey);
    const row = await getRow(user.id, key);
    if (!row || !row.creds_enc) throw bad(`اربط مفاتيح API لشركة ${COURIER_SCHEMAS[key]?.label || key} أولًا لتتبع الشحنة.`);
    if (Number(row.enabled) !== 1) {
      throw new HttpError(400, `تكامل شركة ${COURIER_SCHEMAS[key]?.label || key} معطّل حاليًا؛ فعّله أولًا لتتبع الشحنة.`);
    }
    const creds = decryptCreds(row);
    const res = await ADAPTERS[key].track(creds, row.environment || 'production', order.awb_number, guardedFetch, {
      userId: user.id,
      tokenCache: mylerzTokenCache,
      cfg
    });
    const now = nowIso();
    const restockedProductIds = [];
    await runTx(async () => {
      if (res.mappedOrderStatus === 2) {
        const upd = await q('UPDATE orders SET courier_status = ?, status = 2, delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND user_id = ? AND status = 1')
          .run(res.courierStatus, now, order.id, user.id);
        if (upd.changes !== 1) {
          await q('UPDATE orders SET courier_status = ? WHERE id = ? AND user_id = ?').run(res.courierStatus, order.id, user.id);
        }
      } else if (res.mappedOrderStatus === 3) {
        const upd = await q("UPDATE orders SET courier_status = ?, status = 3, return_reason = COALESCE(NULLIF(return_reason, ''), ?) WHERE id = ? AND user_id = ? AND status = 1")
          .run(res.courierStatus, res.courierStatus || 'مرتجع عبر شركة الشحن', order.id, user.id);
        if (upd.changes === 1) {
          const curOrder = await q('SELECT approval_status FROM orders WHERE id = ? AND user_id = ?').get(order.id, user.id);
          if ((curOrder ? curOrder.approval_status : order.approval_status) !== 'rejected') {
            if (typeof restoreFifoBatches === 'function') {
              await restoreFifoBatches(q, { userId: user.id, orderId: order.id });
            }
            const restockItems = await q('SELECT * FROM order_items WHERE order_id = ? AND product_id IS NOT NULL').all(order.id);
            for (const it of restockItems) {
              await q('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ? AND user_id = ?').run(it.qty, now, it.product_id, user.id);
              restockedProductIds.push(Number(it.product_id));
            }
          }
        } else {
          await q('UPDATE orders SET courier_status = ? WHERE id = ? AND user_id = ?').run(res.courierStatus, order.id, user.id);
        }
      } else {
        await q('UPDATE orders SET courier_status = ? WHERE id = ? AND user_id = ?').run(res.courierStatus, order.id, user.id);
      }
    });
    if (restockedProductIds.length && app.connectors) {
      for (const pid of new Set(restockedProductIds)) {
        if (typeof app.connectors.enqueueStockSyncForProduct === 'function') {
          try { await app.connectors.enqueueStockSyncForProduct(user.id, pid, { reason: `courier_return:${key}` }); } catch (_) {}
        } else if (typeof app.connectors.enqueueStockPush === 'function') {
          const prod = await q('SELECT * FROM products WHERE id = ? AND user_id = ?').get(pid, user.id);
          if (prod) {
            try { await app.connectors.enqueueStockPush(user.id, prod); } catch (_) {}
          }
        }
      }
    }
    return res;
  }

  let pollRunning = false;
  async function pollOpenShipments(limit = 50) {
    if (pollRunning) return { skipped: true, checked: 0, updated: 0 };
    pollRunning = true;
    let checked = 0;
    let updated = 0;
    try {
      const orders = await q(`SELECT o.*, u.store_name, u.phone AS user_phone
        FROM orders o
        JOIN users u ON u.id = o.user_id
        WHERE o.status = 1 AND o.awb_number <> '' AND u.status = 'active' AND u.is_demo = 0
        ORDER BY o.id DESC LIMIT ?`).all(Math.min(100, Math.max(1, Number(limit) || 50)));
      for (const ord of orders) {
        const key = inferCourierKey(ord);
        const conn = await q("SELECT * FROM courier_connections WHERE user_id = ? AND courier = ? AND enabled = 1 AND creds_enc <> ''").get(ord.user_id, key);
        if (!conn) continue;
        checked++;
        try {
          const res = await trackShipment({ id: ord.user_id, store_name: ord.store_name, phone: ord.user_phone }, ord, key);
          if (res.mappedOrderStatus === 2 || res.mappedOrderStatus === 3) updated++;
        } catch (_) {}
      }
      return { skipped: false, checked, updated };
    } finally {
      pollRunning = false;
    }
  }

  return {
    COURIER_KEYS,
    COURIER_SCHEMAS,
    listForUser,
    saveConnection,
    deleteConnection,
    testConnection,
    createAwb,
    trackShipment,
    pollOpenShipments
  };
}

module.exports = {
  COURIER_KEYS,
  COURIER_SCHEMAS,
  mapCourierStatusText,
  maskCourierCredentials,
  validateAndMergeCourierCredentials,
  createCouriers
};
