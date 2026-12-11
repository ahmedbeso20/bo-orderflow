'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { ModalDialog } from '@/components/ConfirmDialog';
import { api, ApiError } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtDate, fmtNum, formatAccountStatusAr } from '@/lib/format';

interface PendingClient {
  id: number;
  storeName: string;
  fullName?: string;
  email?: string;
  phone: string;
  status: string;
  createdAt: string;
}

interface ApprovalItem {
  id: number;
  type: 'product' | 'order';
  name?: string;
  customer?: string;
  approvalStatus: string;
}

interface ModDashboard {
  counts?: {
    pendingClients?: number;
    activeClients?: number;
    rejectedClients?: number;
    totalClients?: number;
  };
  myStats?: {
    myApproved?: number;
    myRejected?: number;
  };
  pendingProducts?: number;
  pendingOrders?: number;
}

type RejectTarget =
  | { kind: 'client'; id: number; label: string }
  | { kind: 'item'; itemType: 'product' | 'order'; id: number; label: string };

export default function ModeratorPanelPage() {
  const { data: boot, error: bootError, reload: reloadBoot } = useBootstrap('moderator');
  const [summary, setSummary] = useState<ModDashboard | null>(null);
  const [clients, setClients] = useState<PendingClient[]>([]);
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [rejectTarget, setRejectTarget] = useState<RejectTarget | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function loadAll() {
    setError('');
    try {
      const [dRes, cRes, aRes] = await Promise.all([
        api.get<ModDashboard>('/api/moderator/dashboard').catch(() => null),
        api.get<{ clients?: PendingClient[] }>('/api/moderator/clients?status=pending').catch(() => ({ clients: [] })),
        api.get<{ products?: ApprovalItem[]; orders?: ApprovalItem[] }>('/api/moderator/approvals?status=pending').catch(() => ({ products: [], orders: [] }))
      ]);
      setSummary(dRes);
      setClients(cRes.clients || []);
      setItems([
        ...(aRes.products || []).map((p) => ({ ...p, type: 'product' as const })),
        ...(aRes.orders || []).map((o) => ({ ...o, type: 'order' as const }))
      ]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تحميل قائمة المراجعة');
    }
  }

  useEffect(() => {
    if (boot?.me?.role === 'moderator') void loadAll();
  }, [boot?.me?.role]);

  async function decideClient(id: number, approve: boolean, reason = '') {
    setNotice('');
    setError('');
    setBusyKey(`client-${id}`);
    try {
      await api.post(
        `/api/moderator/clients/${id}/${approve ? 'approve' : 'reject'}`,
        approve ? {} : { reason: reason.trim() }
      );
      setNotice(approve ? 'تم اعتماد العميل بنجاح ✓' : 'تم رفض العميل وإشعاره بالسبب');
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تنفيذ القرار على حساب العميل');
    } finally {
      setBusyKey('');
    }
  }

  async function decideItem(type: 'product' | 'order', id: number, approve: boolean, reason = '') {
    setNotice('');
    setError('');
    setBusyKey(`${type}-${id}`);
    try {
      await api.post(
        `/api/moderator/approvals/${type}/${id}/${approve ? 'approve' : 'reject'}`,
        approve ? {} : { reason: reason.trim() }
      );
      setNotice(approve ? 'تم الاعتماد وإشعار التاجر ✓' : 'تم الرفض واستعادة المخزون وإشعار التاجر');
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تنفيذ القرار على العنصر');
    } finally {
      setBusyKey('');
    }
  }

  async function submitReject(e: React.FormEvent) {
    e.preventDefault();
    if (!rejectTarget) return;
    const reason = rejectReason.trim();
    if (!reason) {
      setError('يرجى إدخال سبب الرفض');
      return;
    }
    const target = rejectTarget;
    setRejectTarget(null);
    setRejectReason('');
    if (target.kind === 'client') {
      await decideClient(target.id, false, reason);
    } else {
      await decideItem(target.itemType, target.id, false, reason);
    }
  }

  const cCounts = summary?.counts;
  const myStats = summary?.myStats;

  return (
    <AppShell
      title="لوحة مراجعة المشرف"
      subtitle="اعتماد حسابات التجار ومراجعة المنتجات والطلبات"
      user={boot?.me}
      error={bootError}
      onRetry={() => void reloadBoot()}
      nav={[{ href: '/moderator', label: 'قائمة المراجعة', icon: '✅' }]}
    >
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-6">
        <div className="of-card p-4">
          <div className="text-xs text-[var(--muted)]">حسابات بانتظار التفعيل</div>
          <div className="text-xl font-extrabold font-mono-num text-amber-600 mt-1">{fmtNum(cCounts?.pendingClients ?? clients.length)}</div>
        </div>
        <div className="of-card p-4">
          <div className="text-xs text-[var(--muted)]">التجار النشطون</div>
          <div className="text-xl font-extrabold font-mono-num text-emerald-600 mt-1">{fmtNum(cCounts?.activeClients)}</div>
        </div>
        <div className="of-card p-4">
          <div className="text-xs text-[var(--muted)]">عناصر بانتظار المراجعة</div>
          <div className="text-xl font-extrabold font-mono-num mt-1">{fmtNum(items.length)}</div>
        </div>
        <div className="of-card p-4">
          <div className="text-xs text-[var(--muted)]">اعتماداتي</div>
          <div className="text-xl font-extrabold font-mono-num text-[var(--primary)] mt-1">{fmtNum(myStats?.myApproved)}</div>
        </div>
        <div className="of-card p-4">
          <div className="text-xs text-[var(--muted)]">حالات الرفض المسجلة</div>
          <div className="text-xl font-extrabold font-mono-num text-rose-600 mt-1">{fmtNum(myStats?.myRejected)}</div>
        </div>
      </div>

      {notice && <p role="status" className="mb-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 p-3 text-sm font-bold text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="mb-4 rounded-xl bg-rose-50 dark:bg-rose-950/30 p-3 text-sm font-bold text-[var(--danger)]">{error}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="of-card p-6 space-y-3">
          <h2 className="font-extrabold text-base">حسابات العملاء بانتظار التفعيل ({clients.length})</h2>
          {clients.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">لا توجد حسابات معلقة حاليًا.</p>
          ) : (
            clients.map((c) => {
              const isBusy = busyKey === `client-${c.id}`;
              return (
                <div key={c.id} className="rounded-xl border border-[var(--border)] p-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="font-bold">{c.storeName}</div>
                    <div className="text-xs text-[var(--muted)]">
                      <span dir="ltr">{c.email || c.phone}</span> · {formatAccountStatusAr(c.status)} · {fmtDate(c.createdAt)}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void decideClient(c.id, true)}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60"
                    >
                      قبول
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setRejectTarget({ kind: 'client', id: c.id, label: c.storeName });
                        setRejectReason('');
                      }}
                      className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60"
                    >
                      رفض
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </section>

        <section className="of-card p-6 space-y-3">
          <h2 className="font-extrabold text-base">المنتجات والطلبات بانتظار المراجعة ({items.length})</h2>
          {items.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">لا توجد منتجات أو طلبات معلقة حاليًا.</p>
          ) : (
            items.map((item) => {
              const isBusy = busyKey === `${item.type}-${item.id}`;
              const label = item.type === 'product' ? `منتج: ${item.name}` : `طلب #${item.id}: ${item.customer}`;
              return (
                <div key={`${item.type}-${item.id}`} className="rounded-xl border border-[var(--border)] p-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="font-bold">{label}</div>
                    <div className="text-xs text-[var(--muted)]">{formatAccountStatusAr(item.approvalStatus)}</div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void decideItem(item.type, item.id, true)}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60"
                    >
                      اعتماد
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setRejectTarget({ kind: 'item', itemType: item.type, id: item.id, label });
                        setRejectReason('');
                      }}
                      className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-60"
                    >
                      رفض
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </section>
      </div>

      <ModalDialog
        open={Boolean(rejectTarget)}
        title={`رفض: ${rejectTarget?.label || ''}`}
        onClose={() => setRejectTarget(null)}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={submitReject} className="space-y-4">
          <div>
            <label htmlFor="mod-reject-reason" className="text-xs font-bold block mb-1">سبب الرفض (سيُرسل للتاجر)</label>
            <textarea
              id="mod-reject-reason"
              className="of-input min-h-[90px]"
              placeholder="اكتب سببًا واضحًا لمساعدة التاجر على التعديل..."
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setRejectTarget(null)} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold">
              إلغاء
            </button>
            <button type="submit" className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white">
              تأكيد الرفض
            </button>
          </div>
        </form>
      </ModalDialog>
    </AppShell>
  );
}
