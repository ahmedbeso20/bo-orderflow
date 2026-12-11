'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  api,
  clearImpersonationToken,
  getImpersonationStoreName,
  getImpersonationToken,
  subscribeImpersonation
} from '@/lib/api';
import { useTheme } from '@/components/ThemeProvider';
import { OrderFlowLogo } from '@/components/OrderFlowLogo';
import { fmtDate, mapLegacyLink } from '@/lib/format';
import type { NotificationItem, PublicStatus, UserProfile } from '@/lib/types';

export interface NavItem {
  href: string;
  label: string;
  icon: string;
}

export const MERCHANT_NAV: NavItem[] = [
  { href: '/dashboard', label: 'نظرة عامة', icon: '📊' },
  { href: '/dashboard/products', label: 'المنتجات والمخزون', icon: '📦' },
  { href: '/dashboard/orders', label: 'الطلبات والفواتير', icon: '🧾' },
  { href: '/dashboard/returns', label: 'المرتجعات وRTO', icon: '↩️' },
  { href: '/dashboard/cod', label: 'التحصيلات والربح', icon: '💰' },
  { href: '/dashboard/pnl', label: 'الربحية (P&L)', icon: '📈' },
  { href: '/dashboard/customers', label: 'العملاء', icon: '👥' },
  { href: '/dashboard/integrations', label: 'الربط والمنصات', icon: '🔌' },
  { href: '/dashboard/ai', label: 'استوديو الذكاء', icon: '✨' },
  { href: '/dashboard/photo-studio', label: 'استوديو الصور', icon: '📸' },
  { href: '/dashboard/notifications', label: 'الإشعارات', icon: '🔔' },
  { href: '/dashboard/billing', label: 'الباقات والفواتير', icon: '💳' },
  { href: '/dashboard/services', label: 'الخبراء والدعم', icon: '🛟' },
  { href: '/dashboard/settings', label: 'الإعدادات والأمان', icon: '⚙️' }
];

let cachedMaintenanceNotice: string | null = null;
let maintenancePromise: Promise<string> | null = null;

function fetchMaintenanceNotice(): Promise<string> {
  if (cachedMaintenanceNotice !== null) {
    return Promise.resolve(cachedMaintenanceNotice);
  }
  if (!maintenancePromise) {
    maintenancePromise = api
      .get<PublicStatus>('/api/public/status')
      .then((res) => {
        const msg = typeof res?.maintenanceNotice === 'string' ? res.maintenanceNotice.trim() : '';
        cachedMaintenanceNotice = msg;
        return msg;
      })
      .catch(() => '')
      .finally(() => {
        maintenancePromise = null;
      });
  }
  return maintenancePromise;
}

interface AppShellProps {
  title: string;
  subtitle?: string;
  user?: UserProfile | null;
  nav?: NavItem[];
  error?: string | null;
  onRetry?: () => void;
  children: React.ReactNode;
}

export function AppShell({ title, subtitle, user, nav = MERCHANT_NAV, error, onRetry, children }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { theme, toggle } = useTheme();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerRef = useRef<HTMLDialogElement | null>(null);

  // Notifications Center
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifs, setNotifs] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const notifContainerRef = useRef<HTMLDivElement | null>(null);

  // Public maintenance banner
  const [maintenanceNotice, setMaintenanceNotice] = useState('');

  // Read-only impersonation state (in-memory only)
  const [impersonating, setImpersonating] = useState(false);
  const [impersonatedStore, setImpersonatedStore] = useState('');

  useEffect(() => {
    const syncImp = () => {
      setImpersonating(Boolean(getImpersonationToken()));
      setImpersonatedStore(getImpersonationStoreName());
    };
    syncImp();
    return subscribeImpersonation(syncImp);
  }, []);

  useEffect(() => {
    let active = true;
    void fetchMaintenanceNotice().then((msg) => {
      if (active && msg) setMaintenanceNotice(msg);
    });
    return () => {
      active = false;
    };
  }, []);

  // Native <dialog> drawer synchronization for mobile viewports
  useEffect(() => {
    const dialog = drawerRef.current;
    if (!dialog) return;
    if (drawerOpen) {
      if (!dialog.open) {
        dialog.returnValue = '';
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.returnValue = '';
      dialog.close();
    }
  }, [drawerOpen]);

  useEffect(() => {
    const dialog = drawerRef.current;
    if (!dialog) return;

    const onClose = () => {
      dialog.returnValue = '';
      setDrawerOpen(false);
    };
    const onResize = () => {
      if (window.innerWidth >= 1024 && dialog.open) {
        dialog.close();
      }
    };

    dialog.addEventListener('close', onClose);
    window.addEventListener('resize', onResize);

    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = outside(e);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pressedOutside && outside(e)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      return () => {
        dialog.removeEventListener('close', onClose);
        window.removeEventListener('resize', onResize);
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', onClose);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  // Close notifications dropdown on click-outside or Escape
  useEffect(() => {
    if (!notifOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (notifContainerRef.current && !notifContainerRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNotifOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [notifOpen]);

  const loadNotifications = useCallback(async () => {
    if (!user) return;
    try {
      const res = await api.get<{ notifications?: NotificationItem[]; unread?: number }>('/api/notifications');
      const items = res.notifications || [];
      setNotifs(items);
      setUnreadCount(
        typeof res.unread === 'number'
          ? res.unread
          : items.filter((n) => !n.readAt).length
      );
    } catch {
      // ignore notifications load errors
    }
  }, [user]);

  useEffect(() => {
    if (user) void loadNotifications();
  }, [user, loadNotifications]);

  async function markNotifRead(id: number) {
    try {
      await api.post(`/api/notifications/${id}/read`, {});
      await loadNotifications();
    } catch {
      // ignore
    }
  }

  async function markAllNotifsRead() {
    try {
      await api.post('/api/notifications/read-all', {});
      await loadNotifications();
    } catch {
      // ignore
    }
  }

  async function deleteNotif(id: number) {
    try {
      await api.del(`/api/notifications/${id}`);
      await loadNotifications();
    } catch {
      // ignore
    }
  }

  function exitImpersonation() {
    clearImpersonationToken();
    router.push('/owner');
  }

  async function handleLogout() {
    clearImpersonationToken();
    try {
      await api.post('/api/auth/logout');
    } catch {
      // Ignore network errors on logout
    }
    router.push('/login');
  }

  const showImpersonationBanner =
    impersonating || Boolean(user?.readOnly) || Boolean(user?.read_only) || Boolean(user?.impersonatedBy);

  const renderSidebarBody = (mobile: boolean) => (
    <div className="h-full w-64 border-l border-[var(--border)] bg-[var(--surface)] flex flex-col" dir="rtl">
      <div className="p-5 border-b border-[var(--border)] flex items-center justify-between">
        <Link href="/" onClick={() => mobile && setDrawerOpen(false)} className="inline-flex items-center">
          <OrderFlowLogo size={36} wordmarkClassName="text-lg" />
        </Link>
        {mobile && (
          <form method="dialog">
            <button
              type="submit"
              className="rounded-lg p-1.5 text-[var(--muted)] hover:bg-[var(--surface-alt)]"
              aria-label="إغلاق القائمة"
            >
              ✕
            </button>
          </form>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto p-3 space-y-1" aria-label="التنقل الرئيسي">
        {nav.map((item) => {
          const active = pathname === item.href;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? 'page' : undefined}
              onClick={() => mobile && setDrawerOpen(false)}
              className={`flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-semibold transition-colors ${
                active
                  ? 'bg-[#0C5CA4] text-white'
                  : 'text-[var(--ink)] hover:bg-[var(--surface-alt)]'
              }`}
            >
              <span aria-hidden="true">{item.icon}</span>
              <span>{item.label}</span>
              {item.href === '/dashboard/notifications' && unreadCount > 0 && (
                <span
                  className={`mr-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[10px] font-extrabold font-mono-num ${
                    active ? 'bg-white/20 text-white' : 'bg-rose-600 text-white'
                  }`}
                >
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      <div className="p-4 border-t border-[var(--border)] space-y-2">
        {user && (
          <div className="rounded-xl bg-[var(--surface-alt)] p-3 text-xs">
            <div className="font-bold text-sm truncate">{user.storeName || user.fullName}</div>
            <div className="text-[var(--muted)] truncate" dir="ltr">{user.email || user.phone}</div>
          </div>
        )}
        <button
          type="button"
          onClick={handleLogout}
          className="w-full rounded-xl border border-[var(--border)] px-3 py-2 text-xs font-bold hover:bg-[var(--surface-alt)]"
        >
          تسجيل الخروج
        </button>
      </div>
    </div>
  );

  const closedByProps = { closedby: 'any' } as Record<string, string>;

  return (
    <div className="min-h-screen flex bg-[var(--bg)] text-[var(--ink)]">
      {/* Desktop persistent sidebar */}
      <aside className="hidden lg:flex lg:sticky top-0 right-0 z-30 h-screen w-64 shrink-0">
        {renderSidebarBody(false)}
      </aside>

      {/* Mobile accessible modal drawer */}
      <dialog
        ref={drawerRef}
        aria-label="قائمة التنقل الجانبية"
        className="of-drawer-dialog lg:hidden"
        {...closedByProps}
      >
        {renderSidebarBody(true)}
      </dialog>

      <div className="flex-1 min-w-0 flex flex-col">
        {maintenanceNotice && (
          <div
            role="status"
            className="bg-sky-600 text-white px-4 lg:px-8 py-2 text-xs font-bold text-center"
          >
            ⚠️ إشعار هام: {maintenanceNotice}
          </div>
        )}

        {showImpersonationBanner && (
          <div
            role="status"
            className="bg-amber-500 text-slate-950 px-4 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-extrabold"
          >
            <span>
              وضع المعاينة الإدارية (للقراءة فقط) — المتجر: {impersonatedStore || user?.storeName || 'تاجر'} · عمليات الإضافة والتعديل والحذف معطّلة أثناء المعاينة.
            </span>
            <button
              type="button"
              onClick={exitImpersonation}
              className="rounded-lg bg-slate-950 text-white px-3 py-1 text-xs font-bold hover:opacity-90"
            >
              إنهاء المعاينة والعودة للوحة المالك
            </button>
          </div>
        )}

        <header className="sticky top-0 z-20 flex items-center justify-between gap-4 border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur px-4 lg:px-8 py-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-expanded={drawerOpen}
              className="lg:hidden rounded-xl border border-[var(--border)] px-3 py-2 text-sm font-bold"
              aria-label="فتح القائمة"
            >
              ☰
            </button>
            <div className="min-w-0">
              <h1 className="text-lg lg:text-xl font-extrabold truncate">{title}</h1>
              {subtitle && <p className="text-xs text-[var(--muted)] truncate">{subtitle}</p>}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 relative">
            {user && (
              <div className="relative" ref={notifContainerRef}>
                <button
                  type="button"
                  onClick={() => {
                    const next = !notifOpen;
                    setNotifOpen(next);
                    if (next) void loadNotifications();
                  }}
                  aria-expanded={notifOpen}
                  aria-haspopup="true"
                  className="relative rounded-xl border border-[var(--border)] px-3 py-2 text-xs font-bold hover:bg-[var(--surface-alt)]"
                  aria-label="مركز الإشعارات"
                >
                  🔔
                  {unreadCount > 0 && (
                    <span className="absolute -top-1.5 -left-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-extrabold text-white font-mono-num">
                      {unreadCount > 99 ? '99+' : unreadCount}
                    </span>
                  )}
                </button>
                {notifOpen && (
                  <div className="absolute left-0 mt-2 w-80 max-w-[90vw] rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-xl z-50 overflow-hidden">
                    <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)]">
                      <strong className="text-xs">الإشعارات ({unreadCount} غير مقروء)</strong>
                      <button
                        type="button"
                        onClick={() => void markAllNotifsRead()}
                        className="text-[11px] font-bold text-[var(--primary)] hover:underline"
                      >
                        تحديد الكل كمقروء
                      </button>
                    </div>
                    <div className="max-h-80 overflow-y-auto divide-y divide-[var(--border)]">
                      {notifs.length === 0 ? (
                        <p className="p-4 text-xs text-center text-[var(--muted)]">لا توجد إشعارات جديدة.</p>
                      ) : (
                        notifs.slice(0, 20).map((n) => {
                          const targetHref = mapLegacyLink(n.link);
                          return (
                            <div
                              key={n.id}
                              className={`p-3 space-y-1 text-xs ${n.readAt ? 'opacity-70' : 'bg-[#0C5CA4]/5'}`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <Link
                                  href={targetHref}
                                  onClick={() => {
                                    setNotifOpen(false);
                                    if (!n.readAt) void markNotifRead(n.id);
                                  }}
                                  className="font-bold leading-snug hover:text-[var(--primary)] hover:underline"
                                >
                                  {n.title}
                                </Link>
                                <div className="flex items-center gap-1 shrink-0">
                                  {!n.readAt && (
                                    <button
                                      type="button"
                                      onClick={() => void markNotifRead(n.id)}
                                      className="rounded px-1 text-[11px] font-bold text-[var(--primary)] hover:bg-[var(--surface-alt)]"
                                      title="تحديد كمقروء"
                                      aria-label={`تحديد الإشعار "${n.title}" كمقروء`}
                                    >
                                      ✓
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => void deleteNotif(n.id)}
                                    className="rounded px-1 text-[11px] font-bold text-rose-600 hover:bg-[var(--surface-alt)]"
                                    title="حذف"
                                    aria-label={`حذف الإشعار "${n.title}"`}
                                  >
                                    ✕
                                  </button>
                                </div>
                              </div>
                              <p className="text-[var(--muted)] leading-relaxed">{n.body}</p>
                              <div className="text-[10px] text-[var(--muted)]">{fmtDate(n.createdAt)}</div>
                            </div>
                          );
                        })
                      )}
                    </div>
                    <div className="border-t border-[var(--border)] px-4 py-2.5 text-center bg-[var(--surface-alt)]/50">
                      <Link
                        href="/dashboard/notifications"
                        onClick={() => setNotifOpen(false)}
                        className="text-xs font-bold text-[var(--primary)] hover:underline"
                      >
                        عرض كل الإشعارات
                      </Link>
                    </div>
                  </div>
                )}
              </div>
            )}

            {user?.role === 'owner' && !showImpersonationBanner && (
              <Link href="/owner" className="rounded-xl bg-[#0C5CA4] px-3 py-2 text-xs font-bold text-white">
                لوحة المالك
              </Link>
            )}
            {user?.role === 'moderator' && (
              <Link href="/moderator" className="rounded-xl bg-[#0C5CA4] px-3 py-2 text-xs font-bold text-white">
                لوحة المشرف
              </Link>
            )}
            <button
              type="button"
              onClick={toggle}
              className="rounded-xl border border-[var(--border)] px-3 py-2 text-xs font-bold hover:bg-[var(--surface-alt)]"
              aria-label="تبديل المظهر"
            >
              {theme === 'dark' ? '☀️ نهاري' : '🌙 ليلي'}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-8 max-w-7xl w-full mx-auto">
          {error && (
            <div
              role="alert"
              className="mb-5 rounded-xl border border-rose-500/30 bg-rose-50 dark:bg-rose-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm font-bold text-[var(--danger)]"
            >
              <span>{error}</span>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-rose-700"
                >
                  إعادة المحاولة
                </button>
              )}
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
