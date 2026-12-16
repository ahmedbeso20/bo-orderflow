'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { HttpError } = require('./util');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.webmanifest': 'application/manifest+json', '.zip': 'application/zip'
};

const CSP_BASE = "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; frame-src 'self' blob: https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; form-action 'self'";

function parseCookies(header = '') {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* تجاهل */ }
  }
  return out;
}

function securityHeaders(res, cfg) {
  const strictProd = Boolean(cfg.enforcedProd || cfg.production);
  let frameDirective;
  if (strictProd && !cfg.allowIframe) {
    frameDirective = "frame-ancestors 'none'";
    res.setHeader('X-Frame-Options', 'DENY');
  } else if (cfg.allowIframe) {
    frameDirective = "frame-ancestors 'self' https://aistudio.google.com";
  } else {
    frameDirective = "frame-ancestors 'self'";
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  const csp = strictProd
    ? `${CSP_BASE}; ${frameDirective}; upgrade-insecure-requests`
    : `${CSP_BASE}; ${frameDirective}`;
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  if (cfg.hsts && strictProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
}

/** راوتر بسيط: مسارات مثل /api/orders/:id/status */
function createRouter() {
  const routes = [];
  const add = (method) => (pattern, handler, opts = {}) => {
    const keys = [];
    const source = pattern.replace(/[.+*?^${}()|[\]\\]/g, '\\$&').replace(/:([a-zA-Z]+)/g, (_, k) => (keys.push(k), '([^/]+)'));
    routes.push({
      method,
      re: new RegExp(`^${source}$`),
      keys,
      handler,
      auth: opts.auth !== false,
      admin: opts.admin === true,
      owner: opts.owner === true,
      moderator: opts.moderator === true,
      permission: opts.permission || null,
      webhook: opts.webhook === true,
      maxBody: opts.maxBody || null
    });
  };
  return {
    get: add('GET'), post: add('POST'), put: add('PUT'), delete: add('DELETE'),
    match(method, pathname) {
      let pathMatched = false;
      for (const r of routes) {
        const m = r.re.exec(pathname);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== method) continue;
        const params = {};
        try { r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]))); } catch { throw new HttpError(400, 'مسار غير صالح'); }
        return { route: r, params, pathMatched };
      }
      return { route: null, params: {}, pathMatched };
    }
  };
}

/** محدّد معدّل الطلبات في الذاكرة مع سقف أقصى لمنع استنزاف الذاكرة (OOM DoS) */
function createLimiter({ maxEntries = 50_000 } = {}) {
  const hits = new Map();
  const sweep = (now) => {
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  };
  const timer = setInterval(() => sweep(Date.now()), 60_000);
  timer.unref();
  return {
    /** true إذا ما زال الطلب ضمن الحد المسموح */
    hit(key, max, windowMs) {
      const now = Date.now();
      let v = hits.get(key);
      if (!v || v.reset <= now) {
        if (!v && hits.size >= maxEntries) {
          sweep(now);
          while (hits.size >= maxEntries) {
            const oldestKey = hits.keys().next().value;
            if (oldestKey === undefined) break;
            hits.delete(oldestKey);
          }
        }
        v = { n: 0, reset: now + windowMs };
        hits.set(key, v);
      }
      return ++v.n <= max;
    },
    size: () => hits.size,
    reset: (key) => hits.delete(key),
    stop: () => clearInterval(timer)
  };
}

/** محدّد معدّل طلبات دائم محفوظ في قاعدة البيانات (SQLite أو PostgreSQL) للمفاتيح الأمنية الحساسة */
function createSqliteLimiter(q, { maxRows = 100_000 } = {}) {
  const purge = async (now = Date.now()) => {
    const res = await q('DELETE FROM rate_limits WHERE reset_at <= ?').run(now);
    return res?.changes || 0;
  };
  return {
    async hit(key, max, windowMs) {
      const now = Date.now();
      const k = String(key);
      const exists = await q('SELECT 1 FROM rate_limits WHERE key = ?').get(k);
      if (!exists) {
        let total = Number((await q('SELECT COUNT(*) AS c FROM rate_limits').get())?.c || 0);
        if (total >= maxRows) {
          await purge(now);
          total = Number((await q('SELECT COUNT(*) AS c FROM rate_limits').get())?.c || 0);
          if (total >= maxRows) return false;
        }
      }
      const nextReset = now + windowMs;
      const row = await q(`
        INSERT INTO rate_limits (key, n, reset_at)
        VALUES (?, 1, ?)
        ON CONFLICT(key) DO UPDATE SET
          n = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.n + 1 END,
          reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END
        RETURNING n
      `).get(k, nextReset, now, now, nextReset);
      return (row ? Number(row.n) : 1) <= max;
    },
    async size() {
      return Number((await q('SELECT COUNT(*) AS c FROM rate_limits WHERE reset_at > ?').get(Date.now()))?.c || 0);
    },
    async reset(key) {
      await q('DELETE FROM rate_limits WHERE key = ?').run(String(key));
    },
    async purge() {
      return purge(Date.now());
    },
    stop() {}
  };
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'حجم الطلب كبير جدًا')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function clientIp(req, trustProxy, hops = 1) {
  if (trustProxy) {
    const parts = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length) {
      const h = Math.max(1, Number(hops) || 1);
      return parts[Math.max(0, parts.length - h)];
    }
  }
  return req.socket.remoteAddress || '0.0.0.0';
}

function sendJson(res, status, obj, req = null) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  };
  let body = raw;
  if (req && raw.length >= 1024 && /\bgzip\b/i.test(req.headers['accept-encoding'] || '')) {
    body = zlib.gzipSync(raw, { level: 4 });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}

function sendText(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
    ...headers
  });
  res.end(body);
}

/** يقدّم ملفات public مع ETag وضغط gzip، ويرجع index.html للمسارات بدون امتداد */
function createStatic(dir) {
  const root = path.resolve(dir);
  const realRoot = (() => { try { return fs.realpathSync(root); } catch { return root; } })();
  const cache = new Map();

  const load = (abs) => {
    let realAbs;
    try { realAbs = fs.realpathSync(abs); } catch { return null; }
    if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) return null;
    const st = fs.statSync(realAbs, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    let c = cache.get(realAbs);
    if (!c || c.mtime !== st.mtimeMs) {
      const buf = fs.readFileSync(realAbs);
      const ext = path.extname(realAbs).toLowerCase();
      const base = path.basename(realAbs).toLowerCase();
      const type = MIME[ext] || 'application/octet-stream';
      const compressible = /^(text\/|application\/(json|javascript)|image\/svg)/.test(type) && buf.length > 1024;
      let cacheControl = 'no-cache';
      if (base === 'index.html' || base === 'sw.js' || base === 'manifest.webmanifest') {
        cacheControl = 'no-cache';
      } else if (['.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico'].includes(ext)) {
        cacheControl = 'public, max-age=86400, stale-while-revalidate=604800';
      } else if (ext === '.js' || ext === '.css') {
        cacheControl = 'public, max-age=300, stale-while-revalidate=86400';
      }
      c = {
        mtime: st.mtimeMs,
        buf,
        ext,
        type,
        cacheControl,
        br: compressible ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }) : null,
        gz: compressible ? zlib.gzipSync(buf) : null,
        etag: `W/"${st.size}-${Math.round(st.mtimeMs)}"`
      };
      cache.set(realAbs, c);
    }
    return c;
  };

  return (req, res, pathname) => {
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { rel = '/'; }
    if (rel.includes('\0') || rel.split('/').some((s) => s.startsWith('.'))) return sendText(res, 404, 'غير موجود', { 'Content-Type': 'text/plain; charset=utf-8' });
    if (rel.endsWith('/')) rel += 'index.html';
    const abs = path.join(root, path.normalize(rel));
    if (!abs.startsWith(root + path.sep)) return sendText(res, 403, 'ممنوع', { 'Content-Type': 'text/plain; charset=utf-8' });

    const c = load(abs) || (!path.extname(rel) ? load(path.join(root, 'index.html')) : null);
    if (!c) return sendText(res, 404, 'الصفحة غير موجودة', { 'Content-Type': 'text/plain; charset=utf-8' });

    const headers = {
      'Content-Type': c.type,
      'X-Content-Type-Options': 'nosniff',
      ETag: c.etag,
      'Cache-Control': c.cacheControl,
      Vary: 'Accept-Encoding'
    };
    if (c.ext === '.svg') {
      headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
    }
    if (req.headers['if-none-match'] === c.etag) { res.writeHead(304, headers); return res.end(); }
    const ae = req.headers['accept-encoding'] || '';
    const useBr = c.br && /\bbr\b/i.test(ae);
    const useGz = !useBr && c.gz && /\bgzip\b/i.test(ae);
    const body = useBr ? c.br : (useGz ? c.gz : c.buf);
    if (useBr) headers['Content-Encoding'] = 'br';
    else if (useGz) headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  };
}

module.exports = { createRouter, createLimiter, createSqliteLimiter, createStatic, readBody, clientIp, sendJson, sendText, securityHeaders, parseCookies };
