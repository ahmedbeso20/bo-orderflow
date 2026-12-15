import { NextRequest, NextResponse } from 'next/server';

const API_ORIGIN = (process.env.API_ORIGIN || 'http://127.0.0.1:3000').replace(/\/$/, '');
const ALLOW_IFRAME = process.env.ALLOW_IFRAME === '1' || process.env.ALLOW_IFRAME === 'true';
const IS_PROD = process.env.NODE_ENV === 'production';

function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function hasSessionCookie(cookie: string): boolean {
  return /(?:^|;\s*)omni_sid=/.test(cookie);
}

function buildCsp(nonce: string): string {
  const scriptSrc = IS_PROD
    ? `script-src 'self' 'nonce-${nonce}' https://challenges.cloudflare.com`
    : `script-src 'self' 'nonce-${nonce}' 'unsafe-eval' https://challenges.cloudflare.com`;

  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    "connect-src 'self' https://challenges.cloudflare.com",
    'frame-src https://challenges.cloudflare.com blob:',
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ALLOW_IFRAME
      ? "frame-ancestors 'self' https://aistudio.google.com"
      : "frame-ancestors 'none'",
    ...(IS_PROD ? ['upgrade-insecure-requests'] : [])
  ].join('; ');
}

function notFoundResponse(csp: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };
  if (!ALLOW_IFRAME) {
    headers['X-Frame-Options'] = 'DENY';
  }
  return new NextResponse(
    `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>404 — الصفحة غير موجودة | OrderFlow</title></head><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a;text-align:center"><div><h1 style="font-size:56px;margin:0;color:#0C5CA4">404</h1><p style="font-size:18px;font-weight:700">الصفحة المطلوبة غير موجودة</p><a href="/" style="color:#0C5CA4;font-weight:700">العودة إلى الرئيسية</a></div></body></html>`,
    {
      status: 404,
      headers
    }
  );
}

function redirectTo(request: NextRequest, pathname: string, csp: string) {
  const url = request.nextUrl.clone();
  url.pathname = pathname;
  url.search = '';
  const redir = NextResponse.redirect(url);
  redir.headers.set('Content-Security-Policy', csp);
  redir.headers.set('Cache-Control', 'no-store');
  redir.headers.set('X-Content-Type-Options', 'nosniff');
  redir.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!ALLOW_IFRAME) {
    redir.headers.set('X-Frame-Options', 'DENY');
  }
  return redir;
}

function nextWithCsp(request: NextRequest, nonce: string, csp: string) {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  const response = NextResponse.next({
    request: {
      headers: requestHeaders
    }
  });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const nonce = createNonce();
  const csp = buildCsp(nonce);
  const cookie = request.headers.get('cookie') || '';

  const isOwnerPath =
    pathname === '/owner' ||
    pathname.startsWith('/owner/') ||
    pathname === '/admin' ||
    pathname.startsWith('/admin/');
  const isModPath = pathname === '/moderator' || pathname.startsWith('/moderator/');
  const isAuthGatedPath =
    pathname === '/dashboard' ||
    pathname.startsWith('/dashboard/') ||
    pathname === '/setup-2fa';

  if (isAuthGatedPath && !hasSessionCookie(cookie)) {
    return redirectTo(request, '/login', csp);
  }

  if (!isOwnerPath && !isModPath) {
    return nextWithCsp(request, nonce, csp);
  }

  if (!hasSessionCookie(cookie)) {
    return notFoundResponse(csp);
  }

  try {
    const res = await fetch(`${API_ORIGIN}/api/auth/me`, {
      method: 'GET',
      headers: {
        cookie,
        'x-requested-with': 'omniarab'
      },
      cache: 'no-store'
    });
    if (!res.ok) return notFoundResponse(csp);

    const data = (await res.json()) as {
      authenticated?: boolean;
      me?: { role?: string; setup2faRequired?: boolean } | null;
      setup2faRequired?: boolean;
    };

    const role = data?.me?.role;
    if (data?.authenticated === false || !role) return notFoundResponse(csp);

    if (isOwnerPath && role !== 'owner') {
      return notFoundResponse(csp);
    }
    if (isModPath && role !== 'moderator') {
      return notFoundResponse(csp);
    }

    if (data.setup2faRequired || data.me?.setup2faRequired) {
      return redirectTo(request, '/setup-2fa', csp);
    }

    return nextWithCsp(request, nonce, csp);
  } catch {
    return notFoundResponse(csp);
  }
}

export const config = {
  matcher: [
    '/((?!api|_next/static|_next/image|favicon\\.ico|icon\\.svg|icon-192\\.png|icon-512\\.png|logo-mark\\.png|og-image\\.png|manifest\\.webmanifest|sw\\.js).*)'
  ]
};
