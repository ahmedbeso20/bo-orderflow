/**
 * OrderFlow Same-Origin API Client
 *
 * Uses HttpOnly session cookies exclusively via Next.js /api/* same-origin rewrites.
 * Zero authentication tokens are ever stored in localStorage or sessionStorage.
 * Temporary read-only owner impersonation tokens are held in JS memory only.
 */

let impersonationToken = '';
let impersonationStoreName = '';
const impersonationListeners = new Set<() => void>();

export function setImpersonationToken(token: string, storeName = '') {
  impersonationToken = token ? String(token).trim() : '';
  impersonationStoreName = impersonationToken ? storeName : '';
  impersonationListeners.forEach((fn) => fn());
}

export function getImpersonationToken() {
  return impersonationToken;
}

export function getImpersonationStoreName() {
  return impersonationStoreName;
}

export function clearImpersonationToken() {
  impersonationToken = '';
  impersonationStoreName = '';
  impersonationListeners.forEach((fn) => fn());
}

export function subscribeImpersonation(listener: () => void) {
  impersonationListeners.add(listener);
  return () => {
    impersonationListeners.delete(listener);
  };
}

export class ApiError extends Error {
  status: number;
  code?: string;
  data: Record<string, unknown>;

  constructor(status: number, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = typeof data.code === 'string' ? data.code : undefined;
    this.data = data;
  }
}

export async function apiRequest<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<T> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'omniarab'
  };
  if (impersonationToken) {
    headers['X-Impersonate-Token'] = impersonationToken;
  }
  const init: RequestInit = {
    method,
    credentials: 'include',
    headers,
    cache: 'no-store'
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, 'تعذّر الاتصال بالخادم، تأكد من الاتصال وحاول مجددًا');
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof data.error === 'string' ? data.error : 'حدث خطأ غير متوقع';
    throw new ApiError(res.status, message, data);
  }
  return data as T;
}

export const api = {
  get: <T = Record<string, unknown>>(path: string) => apiRequest<T>('GET', path),
  post: <T = Record<string, unknown>>(path: string, body?: unknown) => apiRequest<T>('POST', path, body),
  put: <T = Record<string, unknown>>(path: string, body?: unknown) => apiRequest<T>('PUT', path, body),
  del: <T = Record<string, unknown>>(path: string, body?: unknown) => apiRequest<T>('DELETE', path, body)
};

function parseFilenameFromDisposition(header: string | null): string {
  if (!header) return '';
  const utf8Match = header.match(/filename\*=UTF-8''([^;\s]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      return utf8Match[1];
    }
  }
  const plainMatch = header.match(/filename="?([^";\n]+)"?/i);
  return plainMatch?.[1]?.trim() || '';
}

export async function downloadAuthedFile(
  url: string,
  filename?: string,
  options?: { openInNewTab?: boolean }
): Promise<void> {
  if (typeof window === 'undefined') return;
  const openInNewTab = Boolean(options?.openInNewTab);

  // For normal sessions viewing print HTML (invoices/AWBs), opening the same-origin route directly preserves CSP nonces and relative scripts
  if (openInNewTab && !impersonationToken) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }

  const headers: Record<string, string> = {
    'X-Requested-With': 'omniarab'
  };
  if (impersonationToken) {
    headers['X-Impersonate-Token'] = impersonationToken;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers,
      cache: 'no-store'
    });
  } catch {
    throw new ApiError(0, 'تعذّر الاتصال بالخادم، تأكد من الاتصال وحاول مجددًا');
  }

  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const message = typeof data.error === 'string' ? data.error : 'تعذر تنزيل الملف المطلوب';
    throw new ApiError(res.status, message, data);
  }

  const contentType = res.headers.get('content-type') || '';
  let blob: Blob;
  if (openInNewTab && contentType.includes('text/html')) {
    const html = await res.text();
    const baseTag = `<base href="${window.location.origin}/">`;
    const withBase = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (m) => `${m}${baseTag}`)
      : `${baseTag}${html}`;
    blob = new Blob([withBase], { type: 'text/html; charset=utf-8' });
  } else {
    blob = await res.blob();
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    if (openInNewTab) {
      const opened = window.open(objectUrl, '_blank', 'noopener,noreferrer');
      if (opened) {
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
        return;
      }
    }
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename || parseFilenameFromDisposition(res.headers.get('content-disposition')) || 'download';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 5_000);
  } catch {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function openAuthedDocument(url: string, fallbackFilename = 'document.html'): Promise<void> {
  return downloadAuthedFile(url, fallbackFilename, { openInNewTab: true });
}
