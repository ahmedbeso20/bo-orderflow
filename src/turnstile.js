'use strict';
// Cloudflare Turnstile server-side CAPTCHA verification (zero external dependencies)
const { HttpError } = require('./util');

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/**
 * Verifies a Cloudflare Turnstile response token against Cloudflare's siteverify endpoint.
 * When TURNSTILE_SECRET_KEY is not configured, verification is skipped (returns { verified: true, skipped: true }).
 * When TURNSTILE_SECRET_KEY is configured, missing or invalid tokens fail closed with HTTP 400.
 */
async function verifyTurnstileToken(token, remoteIp, cfg = {}) {
  const secret = String(cfg.turnstileSecretKey || '').trim();
  if (!secret) {
    return { verified: true, skipped: true };
  }

  const responseToken = String(token || '').trim();
  if (!responseToken) {
    throw new HttpError(400, 'يرجى إتمام التحقق الأمني (CAPTCHA) للمتابعة.', { code: 'CAPTCHA_REQUIRED' });
  }

  const fetchFn = cfg.fetch || globalThis.fetch;
  const form = new URLSearchParams({
    secret,
    response: responseToken
  });
  if (remoteIp) form.set('remoteip', String(remoteIp));

  let res;
  try {
    res = await fetchFn(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    throw new HttpError(502, 'تعذر التحقق الأمني (CAPTCHA) حاليًا، يرجى المحاولة مرة أخرى.', { code: 'CAPTCHA_UNAVAILABLE' });
  }

  if (!res || !res.ok) {
    throw new HttpError(502, 'تعذر التحقق الأمني (CAPTCHA) حاليًا، يرجى المحاولة مرة أخرى.', { code: 'CAPTCHA_UNAVAILABLE' });
  }

  const data = await res.json().catch(() => null);
  if (!data || data.success !== true) {
    throw new HttpError(400, 'فشل التحقق الأمني (CAPTCHA)؛ يرجى إعادة المحاولة.', {
      code: 'CAPTCHA_FAILED',
      errors: Array.isArray(data?.['error-codes']) ? data['error-codes'] : []
    });
  }

  const verifiedHost = String(data.hostname || '').trim().toLowerCase();
  if (cfg.enforcedProd && verifiedHost) {
    const allowedHosts = new Set();
    const rawList = [cfg.appUrl, ...(Array.isArray(cfg.allowedOrigins) ? cfg.allowedOrigins : [])];
    for (const raw of rawList) {
      if (!raw) continue;
      try {
        const h = new URL(String(raw)).hostname.toLowerCase();
        if (h) {
          allowedHosts.add(h);
          if (cfg.isAiStudioHost && /^ais-(dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/i.test(h)) {
            allowedHosts.add(/^ais-dev-/i.test(h) ? h.replace(/^ais-dev-/i, 'ais-pre-') : h.replace(/^ais-pre-/i, 'ais-dev-'));
          }
        }
      } catch { /* ignore */ }
    }
    if (allowedHosts.size > 0 && !allowedHosts.has(verifiedHost)) {
      throw new HttpError(400, 'فشل التحقق الأمني (CAPTCHA)؛ النطاق غير مطابق.', {
        code: 'CAPTCHA_HOSTNAME_MISMATCH'
      });
    }
  }

  return { verified: true, skipped: false, hostname: data.hostname || '' };
}

module.exports = { verifyTurnstileToken, SITEVERIFY_URL };
