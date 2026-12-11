'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/AppShell';
import { api, ApiError } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtDate, fmtNum } from '@/lib/format';
import type { NotificationItem, SettingsData } from '@/lib/types';

type FilterTab = 'all' | 'unread';
type NotificationPrefKey = 's' | 'o' | 'f' | 'w';
type NotificationPrefs = Record<NotificationPrefKey, boolean>;
type SettingsWithNotifications = SettingsData & {
  notifications?: Record<string, number | boolean>;
};

const NOTIFICATION_PREF_ITEMS: Array<{
  key: NotificationPrefKey;
  title: string;
  description: string;
}> = [
  {
    key: 's',
    title: 'تنبيهات انخفاض المخزون',
    description: 'تنبيه فوري عند انخفاض مخزون أي منتج لأقل من ٥ قطع'
  },
  {
    key: 'o',
    title: 'إشعارات الطلبات الجديدة',
    description: 'إشعار عند وصول طلب جديد من أمازون أو نون أو جوميا'
  },
  {
    key: 'f',
    title: 'تنبيهات تعذّر المزامنة',
    description: 'تنبيه في حال تعذّر مزامنة الأسعار أو المخزون مع المنصات'
  },
  {
    key: 'w',
    title: 'ملخص واتساب اليومي',
    description: 'إرسال ملخص المبيعات اليومي على واتساب'
  }
];

const DEFAULT_PREFS: NotificationPrefs = {
  s: false,
  o: false,
  f: false,
  w: false
};

const LEGACY_HASH_ROUTES: Record<string, string> = {
  '/': '/dashboard',
  '/dash': '/dashboard',
  '/dashboard': '/dashboard',
  '/prod': '/dashboard/products',
  '/products': '/dashboard/products',
  '/ord': '/dashboard/orders',
  '/orders': '/dashboard/orders',
  '/ret': '/dashboard/returns',
  '/returns': '/dashboard/returns',
  '/cod': '/dashboard/cod',
  '/pnl': '/dashboard/pnl',
  '/profit': '/dashboard/pnl',
  '/finance': '/dashboard/pnl',
  '/cust': '/dashboard/customers',
  '/customers': '/dashboard/customers',
  '/int': '/dashboard/integrations',
  '/integrations': '/dashboard/integrations',
  '/ai': '/dashboard/ai',
  '/studio': '/dashboard/photo-studio',
  '/photo-studio': '/dashboard/photo-studio',
  '/pay': '/dashboard/billing',
  '/billing': '/dashboard/billing',
  '/plan': '/dashboard/billing',
  '/help': '/dashboard/services',
  '/support': '/dashboard/services',
  '/services': '/dashboard/services',
  '/set': '/dashboard/settings',
  '/settings': '/dashboard/settings',
  '/notif': '/dashboard/notifications',
  '/notifications': '/dashboard/notifications',
  '/owner': '/owner',
  '/moderator': '/moderator',
  '/setup-2fa': '/setup-2fa'
};

function resolveNotifHref(link?: string | null): string | null {
  if (!link || typeof link !== 'string') return null;
  const trimmed = link.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('#/')) {
    const rawPath = trimmed.slice(1).split(/[?#]/)[0].replace(/\/+$/, '') || '/';
    if (LEGACY_HASH_ROUTES[rawPath]) return LEGACY_HASH_ROUTES[rawPath];
    if (rawPath.startsWith('/owner/')) return '/owner';
    if (rawPath.startsWith('/moderator/')) return '/moderator';
    return '/dashboard';
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
    return trimmed;
  }

  return null;
}

function normalizePrefs(raw?: Record<string, number | boolean>): NotificationPrefs {
  return {
    s: Boolean(raw?.s),
    o: Boolean(raw?.o),
    f: Boolean(raw?.f),
    w: Boolean(raw?.w)
  };
}

function typeMeta(type: string): { label: string; cls: string } {
  switch (type) {
    case 'ok':
    case 'success':
      return {
        label: 'مكتمل',
        cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
      };
    case 'warning':
    case 'warn':
      return {
        label: 'تنبيه',
        cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
      };
    case 'error':
    case 'danger':
      return {
        label: 'مهم',
        cls: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200'
      };
    default:
      return {
        label: 'معلومة',
        cls: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200'
      };
  }
}

export default function NotificationsPage() {
  const { data: boot } = useBootstrap();
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [filter, setFilter] = useState<FilterTab>('all');
  const [loadingList, setLoadingList] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [markingAll, setMarkingAll] = useState(false);

  const [prefs, setPrefs] = useState<NotificationPrefs>(DEFAULT_PREFS);
  const [savedPrefs, setSavedPrefs] = useState<NotificationPrefs>(DEFAULT_PREFS);
  const [savingPrefs, setSavingPrefs] = useState(false);

  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const isReadOnly = Boolean(boot?.me?.readOnly || boot?.me?.impersonatedBy);

  useEffect(() => {
    const settings = boot?.settings as SettingsWithNotifications | undefined;
    if (settings) {
      const normalized = normalizePrefs(settings.notifications);
      setPrefs(normalized);
      setSavedPrefs(normalized);
    }
  }, [boot?.settings]);

  const loadNotifications = useCallback(async () => {
    setLoadingList(true);
    setError('');
    try {
      const res = await api.get<{
        notifications?: NotificationItem[];
        unreadCount?: number;
        unread?: number;
      }>('/api/notifications');
      const list = res.notifications || [];
      setItems(list);
      const count =
        typeof res.unreadCount === 'number'
          ? res.unreadCount
          : typeof res.unread === 'number'
            ? res.unread
            : list.filter((n) => !n.readAt).length;
      setUnreadCount(count);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر تحميل الإشعارات.');
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    if (boot?.me) {
      void loadNotifications();
    }
  }, [boot?.me, loadNotifications]);

  async function handleMarkRead(id: number) {
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      await api.post(`/api/notifications/${id}/read`, {});
      setItems((prev) =>
        prev.map((n) => (n.id === id ? { ...n, readAt: n.readAt || new Date().toISOString() } : n))
      );
      setUnreadCount((prev) => Math.max(0, prev - 1));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر تحديث حالة الإشعار.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleMarkAllRead() {
    setMarkingAll(true);
    setError('');
    setNotice('');
    try {
      await api.post('/api/notifications/read-all', {});
      const now = new Date().toISOString();
      setItems((prev) => prev.map((n) => ({ ...n, readAt: n.readAt || now })));
      setUnreadCount(0);
      setNotice('تم تحديد جميع الإشعارات كمقروءة.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر تحديد الإشعارات كمقروءة.');
    } finally {
      setMarkingAll(false);
    }
  }

  async function handleDelete(item: NotificationItem) {
    setBusyId(item.id);
    setError('');
    setNotice('');
    try {
      await api.del(`/api/notifications/${item.id}`);
      setItems((prev) => prev.filter((n) => n.id !== item.id));
      if (!item.readAt) {
        setUnreadCount((prev) => Math.max(0, prev - 1));
      }
      setNotice('تم حذف الإشعار.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر حذف الإشعار.');
    } finally {
      setBusyId(null);
    }
  }

  const changedKeys = useMemo(
    () => NOTIFICATION_PREF_ITEMS.map((i) => i.key).filter((k) => prefs[k] !== savedPrefs[k]),
    [prefs, savedPrefs]
  );

  async function handleSavePreferences(e: React.FormEvent) {
    e.preventDefault();
    if (changedKeys.length === 0) return;
    setSavingPrefs(true);
    setError('');
    setNotice('');
    try {
      let latest: Record<string, number | boolean> | undefined;
      for (const key of changedKeys) {
        const res = await api.put<{ notifications?: Record<string, number | boolean> }>(
          '/api/settings/notifications',
          { key, on: prefs[key] }
        );
        if (res.notifications) latest = res.notifications;
      }
      const next = latest ? normalizePrefs(latest) : { ...prefs };
      setPrefs(next);
      setSavedPrefs(next);
      setNotice('تم حفظ تفضيلات الإشعارات بنجاح.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر حفظ تفضيلات الإشعارات.');
    } finally {
      setSavingPrefs(false);
    }
  }

  const visibleItems = useMemo(
    () => (filter === 'unread' ? items.filter((n) => !n.readAt) : items),
    [items, filter]
  );

  return (
    <AppShell
      title="مركز الإشعارات والتنبيهات"
      subtitle="متابعة تنبيهات المخزون والطلبات والمزامنة وتخصيص تفضيلات الإشعارات"
      user={boot?.me}
    >
      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="mb-4 rounded-xl border border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-3 text-sm font-bold text-emerald-800 dark:text-emerald-200"
        >
          {notice}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-rose-500/30 bg-rose-50 dark:bg-rose-950/30 px-4 py-3 text-sm font-bold text-[var(--danger)]"
        >
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Notifications Feed */}
        <section className="lg:col-span-8 of-card overflow-hidden">
          <div className="px-5 py-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2" role="tablist" aria-label="تصفية الإشعارات">
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                onClick={() => setFilter('all')}
                className={`rounded-xl px-3.5 py-1.5 text-xs font-bold transition-colors cursor-pointer ${
                  filter === 'all'
                    ? 'bg-[#0C5CA4] text-white'
                    : 'border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)]'
                }`}
              >
                الكل ({fmtNum(items.length)})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'unread'}
                onClick={() => setFilter('unread')}
                className={`rounded-xl px-3.5 py-1.5 text-xs font-bold transition-colors cursor-pointer ${
                  filter === 'unread'
                    ? 'bg-[#0C5CA4] text-white'
                    : 'border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)]'
                }`}
              >
                غير المقروءة ({fmtNum(unreadCount)})
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={loadingList}
                onClick={() => void loadNotifications()}
                className="rounded-xl border border-[var(--border)] px-3 py-1.5 text-xs font-bold hover:bg-[var(--surface-alt)] disabled:opacity-50 cursor-pointer"
              >
                {loadingList ? 'جارٍ التحديث…' : 'تحديث'}
              </button>
              <button
                type="button"
                disabled={markingAll || unreadCount === 0 || isReadOnly}
                onClick={() => void handleMarkAllRead()}
                className="rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] px-3.5 py-1.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {markingAll ? 'جارٍ التحديد…' : 'تحديد الكل كمقروء'}
              </button>
            </div>
          </div>

          {loadingList && items.length === 0 ? (
            <div role="status" className="p-10 text-center text-xs text-[var(--muted)]">
              جارٍ تحميل الإشعارات…
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="p-12 text-center space-y-2">
              <div className="text-3xl" aria-hidden="true">🔔</div>
              <p className="text-sm font-bold">
                {filter === 'unread' ? 'لا توجد إشعارات غير مقروءة' : 'لا توجد إشعارات حتى الآن'}
              </p>
              <p className="text-xs text-[var(--muted)]">
                {filter === 'unread'
                  ? 'لقد قرأت جميع التنبيهات الواردة.'
                  : 'ستظهر هنا تحديثات الطلبات والمخزون والباقة والمزامنة فور وصولها.'}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {visibleItems.map((n) => {
                const isUnread = !n.readAt;
                const isBusy = busyId === n.id;
                const badge = typeMeta(n.type);
                const href = resolveNotifHref(n.link);

                return (
                  <li
                    key={n.id}
                    className={`p-4 sm:p-5 transition-colors ${
                      isUnread ? 'bg-[#0C5CA4]/5' : 'opacity-85'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1.5 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          {isUnread && (
                            <span
                              className="inline-block h-2 w-2 rounded-full bg-[#0C5CA4]"
                              aria-label="غير مقروء"
                            />
                          )}
                          <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badge.cls}`}>
                            {badge.label}
                          </span>
                          <h2 className="text-sm font-extrabold leading-snug">{n.title}</h2>
                        </div>
                        <p className="text-xs text-[var(--muted)] leading-relaxed">{n.body}</p>
                        <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px] text-[var(--muted)]">
                          <span>{fmtDate(n.createdAt)}</span>
                          {href && (
                            <Link
                              href={href}
                              className="font-bold text-[var(--primary)] hover:underline"
                            >
                              عرض التفاصيل ←
                            </Link>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {isUnread && (
                          <button
                            type="button"
                            disabled={isBusy || isReadOnly}
                            onClick={() => void handleMarkRead(n.id)}
                            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)] px-2.5 py-1 text-[11px] font-bold text-[var(--primary)] disabled:opacity-50 cursor-pointer"
                          >
                            {isBusy ? 'جارٍ…' : 'تحديد كمقروء'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isBusy || isReadOnly}
                          onClick={() => void handleDelete(n)}
                          className="rounded-lg border border-rose-300 dark:border-rose-800 px-2.5 py-1 text-[11px] font-bold text-[var(--danger)] hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50 cursor-pointer"
                        >
                          حذف
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Notification Preferences */}
        <aside className="lg:col-span-4 of-card p-5 h-fit space-y-4">
          <div>
            <h2 className="font-extrabold text-sm">تفضيلات التنبيهات</h2>
            <p className="text-xs text-[var(--muted)] mt-1">
              اختر أنواع الإشعارات التي ترغب في تفعيلها لمتجرك ثم اضغط حفظ.
            </p>
          </div>

          <form onSubmit={(e) => void handleSavePreferences(e)} className="space-y-3">
            {NOTIFICATION_PREF_ITEMS.map((item) => {
              const checkboxId = `notif-pref-${item.key}`;
              return (
                <div
                  key={item.key}
                  className="rounded-xl border border-[var(--border)] p-3.5 flex items-start gap-3"
                >
                  <input
                    id={checkboxId}
                    type="checkbox"
                    disabled={savingPrefs || isReadOnly}
                    checked={prefs[item.key]}
                    onChange={(e) =>
                      setPrefs((prev) => ({ ...prev, [item.key]: e.target.checked }))
                    }
                    className="mt-0.5 h-4 w-4 shrink-0 accent-[#0C5CA4] cursor-pointer"
                  />
                  <label htmlFor={checkboxId} className="space-y-0.5 cursor-pointer flex-1">
                    <span className="block text-xs font-extrabold">{item.title}</span>
                    <span className="block text-[11px] text-[var(--muted)] leading-relaxed">
                      {item.description}
                    </span>
                  </label>
                </div>
              );
            })}

            <button
              type="submit"
              disabled={savingPrefs || changedKeys.length === 0 || isReadOnly}
              className="w-full rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] py-2.5 text-xs font-bold text-white disabled:opacity-50 transition-colors cursor-pointer"
            >
              {savingPrefs ? 'جارٍ الحفظ…' : 'حفظ التفضيلات'}
            </button>
          </form>
        </aside>
      </div>
    </AppShell>
  );
}
