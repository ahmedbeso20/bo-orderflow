'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import { ConfirmDialog, ModalDialog } from '@/components/ConfirmDialog';
import { api, ApiError, downloadAuthedFile, setImpersonationToken } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import {
  fmtDate,
  fmtEGP,
  fmtNum,
  formatAccountStatusAr,
  formatAuditActionAr,
  formatPaymentStatusAr,
  formatPlanAr,
  formatTicketStatusAr
} from '@/lib/format';
import type { ServiceRequest, SupportTicket } from '@/lib/types';

type OwnerTab =
  | 'overview'
  | 'readiness'
  | 'clients'
  | 'moderators'
  | 'approvals'
  | 'payments'
  | 'security'
  | 'pii'
  | 'tickets'
  | 'services'
  | 'settings'
  | 'audit';

interface ClientRow {
  id: number;
  storeName: string;
  fullName?: string;
  email?: string;
  phone: string;
  planName: string;
  plan?: string;
  planCycle?: string;
  planExpiresAt?: string | null;
  status: string;
  rejectReason?: string;
  productsCount?: number;
  ordersCount?: number;
  totalPaid?: number;
  createdAt: string;
}

interface ClientDetailData {
  client: ClientRow;
  counts?: { products?: number; orders?: number; lowStock?: number };
  payments?: PaymentRow[];
  auditLogs?: AuditRow[];
}

interface ModeratorRow {
  id: number;
  fullName: string;
  email: string;
  phone: string;
  status: string;
  totpEnabled: boolean;
  permissions: Record<string, boolean>;
  totalActions: number;
  createdAt: string;
}

interface ApprovalRow {
  id: number;
  type: 'product' | 'order';
  name?: string;
  customer?: string;
  storeName?: string;
  approvalStatus?: string;
}

interface PaymentRow {
  id: number;
  txRef: string;
  storeName?: string;
  plan: string;
  amount: number;
  status: string;
  method?: string;
  createdAt: string;
}

interface CouponRow {
  id: number;
  code: string;
  type: 'pct' | 'fixed';
  value: number;
  desc: string;
  active: boolean;
  usedCount?: number;
}

interface SecurityEventRow {
  id: number;
  severity: string;
  title: string;
  acknowledgedAt: string | null;
  createdAt: string;
}

interface PiiLogRow {
  id: number;
  actorName: string;
  actorRole: string;
  merchantName: string;
  action: string;
  count: number;
  ip: string;
  createdAt: string;
}

interface AuditRow {
  id: number;
  actorName: string;
  actorRole: string;
  action: string;
  createdAt: string;
}

interface BackupRow {
  filename?: string;
  file?: string;
  size?: number;
  encrypted?: boolean;
  createdAt?: string;
}

interface ReadinessData {
  production: boolean;
  email: { configured: boolean; provider: string; fromConfigured: boolean };
  sms: { configured: boolean; provider: string };
  kashier: { active: boolean; configured: boolean; mode: string; webhookUrl: string; provider: string };
  gemini: { configured: boolean; model: string };
  backup: {
    encryptionConfigured: boolean;
    s3Configured: boolean;
    lastBackupAt: string | null;
    lastBackupFile: string | null;
    lastBackupEncrypted: boolean;
    lastUploadStatus: string;
    lastUploadedAt: string | null;
  };
  turnstile: { enabled: boolean; siteKeyConfigured: boolean; secretKeyConfigured: boolean };
  alerts: { webhookConfigured: boolean; errorWebhookConfigured: boolean; unackSecurityEvents: number };
}

interface PendingConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  run: () => Promise<void>;
  successMsg: string;
}

const ROLE_LABELS: Record<string, string> = {
  owner: 'المالك',
  moderator: 'مشرف',
  client: 'تاجر',
  system: 'النظام'
};

export default function OwnerPanelPage() {
  const router = useRouter();
  const { data: boot, error: bootError, reload: reloadBoot } = useBootstrap('owner');
  const [tab, setTab] = useState<OwnerTab>('overview');
  const [kpis, setKpis] = useState<Record<string, number>>({});
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [clientQuery, setClientQuery] = useState('');
  const [selectedClient, setSelectedClient] = useState<ClientDetailData | null>(null);
  const [loadingClientDetail, setLoadingClientDetail] = useState(false);
  const [planForm, setPlanForm] = useState<{ plan: string; cycle: string }>({ plan: 'pro', cycle: 'monthly' });

  // Native modals state
  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null);
  const [rejectModalClient, setRejectModalClient] = useState<ClientRow | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectApprovalItem, setRejectApprovalItem] = useState<ApprovalRow | null>(null);
  const [rejectApprovalReason, setRejectApprovalReason] = useState('');
  const [rejectPaymentRow, setRejectPaymentRow] = useState<PaymentRow | null>(null);
  const [rejectPaymentReason, setRejectPaymentReason] = useState('');
  const [refundModalPayment, setRefundModalPayment] = useState<PaymentRow | null>(null);
  const [refundReason, setRefundReason] = useState('استرداد بناءً على طلب العميل');
  const [refundDowngrade, setRefundDowngrade] = useState(true);
  const [editCoupon, setEditCoupon] = useState<{ id: number; code: string; type: 'pct' | 'fixed'; value: string; desc: string; active: boolean } | null>(null);

  const [moderators, setModerators] = useState<ModeratorRow[]>([]);
  const [permMeta, setPermMeta] = useState<Array<{ key: string; label: string }>>([]);
  const [modForm, setModForm] = useState({ fullName: '', email: '', phone: '', password: '' });
  const [approvals, setApprovals] = useState<ApprovalRow[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [coupons, setCoupons] = useState<CouponRow[]>([]);
  const [couponForm, setCouponForm] = useState({ code: '', type: 'pct' as 'pct' | 'fixed', value: '15', desc: '' });
  const [secEvents, setSecEvents] = useState<SecurityEventRow[]>([]);
  const [piiLogs, setPiiLogs] = useState<PiiLogRow[]>([]);
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [services, setServices] = useState<ServiceRequest[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [platSettings, setPlatSettings] = useState<Record<string, string>>({});
  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [readiness, setReadiness] = useState<ReadinessData | null>(null);
  const [replyText, setReplyText] = useState<Record<number, string>>({});
  const [serviceAdminNotes, setServiceAdminNotes] = useState<Record<number, string>>({});
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function openClientDetail(clientId: number) {
    setLoadingClientDetail(true);
    setError('');
    try {
      const res = await api.get<ClientDetailData>(`/api/owner/clients/${clientId}`);
      setSelectedClient(res);
      setPlanForm({ plan: res.client.plan || 'free', cycle: res.client.planCycle || 'monthly' });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تحميل تفاصيل العميل');
    } finally {
      setLoadingClientDetail(false);
    }
  }

  async function startImpersonation(client: ClientRow) {
    setError('');
    try {
      const res = await api.post<{ token?: string; impersonationToken?: string }>(`/api/owner/clients/${client.id}/impersonate`, {});
      const tok = res.token || res.impersonationToken;
      if (!tok) throw new ApiError(500, 'لم يتم استلام رمز المعاينة');
      setImpersonationToken(tok, client.storeName);
      router.push('/dashboard');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر بدء معاينة حساب العميل');
    }
  }

  async function loadTab(activeTab: OwnerTab, q = clientQuery) {
    setError('');
    try {
      if (activeTab === 'overview') {
        const res = await api.get<{ kpis?: Record<string, number> }>('/api/owner/dashboard');
        setKpis(res.kpis || {});
      } else if (activeTab === 'readiness') {
        const res = await api.get<ReadinessData>('/api/owner/readiness');
        setReadiness(res);
      } else if (activeTab === 'clients') {
        const res = await api.get<{ clients?: ClientRow[] }>(`/api/owner/clients?q=${encodeURIComponent(q)}`);
        setClients(res.clients || []);
      } else if (activeTab === 'moderators') {
        const res = await api.get<{ moderators?: ModeratorRow[]; permissionMeta?: Record<string, { label: string }> | Array<{ key: string; label: string }> }>('/api/owner/moderators');
        setModerators(res.moderators || []);
        if (Array.isArray(res.permissionMeta)) {
          setPermMeta(res.permissionMeta);
        } else if (res.permissionMeta) {
          setPermMeta(Object.entries(res.permissionMeta).map(([key, v]) => ({ key, label: v.label || key })));
        }
      } else if (activeTab === 'approvals') {
        const res = await api.get<{ products?: ApprovalRow[]; orders?: ApprovalRow[] }>('/api/owner/approvals?status=pending');
        setApprovals([
          ...(res.products || []).map((p) => ({ ...p, type: 'product' as const })),
          ...(res.orders || []).map((o) => ({ ...o, type: 'order' as const }))
        ]);
      } else if (activeTab === 'payments') {
        const [pRes, cRes] = await Promise.all([
          api.get<{ payments?: PaymentRow[] }>('/api/owner/payments'),
          api.get<{ coupons?: CouponRow[] }>('/api/owner/coupons')
        ]);
        setPayments(pRes.payments || []);
        setCoupons(cRes.coupons || []);
      } else if (activeTab === 'security') {
        const res = await api.get<{ events?: SecurityEventRow[] }>('/api/owner/security');
        setSecEvents(res.events || []);
      } else if (activeTab === 'pii') {
        const res = await api.get<{ logs?: PiiLogRow[] }>('/api/owner/pii-log');
        setPiiLogs(res.logs || []);
      } else if (activeTab === 'tickets') {
        const res = await api.get<{ tickets?: SupportTicket[] }>('/api/owner/tickets');
        setTickets(res.tickets || []);
      } else if (activeTab === 'services') {
        const res = await api.get<{ requests?: ServiceRequest[] }>('/api/owner/services');
        setServices(res.requests || []);
      } else if (activeTab === 'settings') {
        const res = await api.get<{ settings?: Record<string, string>; backups?: BackupRow[] }>('/api/owner/settings');
        setPlatSettings(res.settings || {});
        setBackups(res.backups || []);
      } else if (activeTab === 'audit') {
        const res = await api.get<{ logs?: AuditRow[] }>('/api/owner/audit');
        setAudit(res.logs || []);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تحميل البيانات');
    }
  }

  useEffect(() => {
    if (boot?.me?.role === 'owner') void loadTab(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boot?.me?.role, tab]);

  async function runAction(fn: () => Promise<void>, successMsg: string, reloadCurrent = true) {
    setNotice('');
    setError('');
    try {
      await fn();
      setNotice(successMsg);
      if (reloadCurrent) await loadTab(tab);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تنفيذ الإجراء');
    }
  }

  async function handleSendTicketReply(ticketId: number) {
    const reply = (replyText[ticketId] || '').trim();
    if (!reply) {
      setNotice('');
      setError('يرجى كتابة نص الرد قبل الإرسال');
      return;
    }
    await runAction(async () => {
      await api.post(`/api/owner/tickets/${ticketId}/reply`, { reply, status: 'resolved' });
      setReplyText((prev) => ({ ...prev, [ticketId]: '' }));
    }, 'تم إرسال الرد وإشعار التاجر ✓');
  }

  async function handleExportPiiCsv() {
    setError('');
    try {
      await downloadAuthedFile('/api/owner/pii-log/export.csv', 'orderflow-pii-log.csv');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تصدير سجل PII');
    }
  }

  const tabs: Array<[OwnerTab, string]> = [
    ['overview', '📊 النظرة العامة'],
    ['readiness', '🩺 جاهزية الإنتاج'],
    ['clients', '🏪 العملاء'],
    ['moderators', '🧑‍💼 المشرفون'],
    ['approvals', '✅ الاعتمادات'],
    ['payments', '💳 المدفوعات والكوبونات'],
    ['security', '🚨 التنبيهات الأمنية'],
    ['pii', '🔐 سجل PII'],
    ['tickets', '💬 الدعم'],
    ['services', '💼 الخبراء'],
    ['settings', '⚙️ الإعدادات والنسخ'],
    ['audit', '📜 سجل المراقبة']
  ];

  return (
    <AppShell
      title="لوحة تحكم المالك"
      subtitle="الإدارة الشاملة، المشرفون، الاعتمادات، جاهزية الإنتاج، وسجل PII والأمان"
      user={boot?.me}
      error={bootError}
      onRetry={() => void reloadBoot()}
      nav={[
        { href: '/owner', label: 'لوحة المالك', icon: '🛡️' },
        { href: '/dashboard', label: 'معاينة التاجر', icon: '📊' }
      ]}
    >
      <div className="flex flex-wrap gap-2 mb-6">
        {tabs.map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => { setTab(k); setNotice(''); setError(''); }}
            className={`rounded-xl px-3.5 py-2 text-xs font-bold ${
              tab === k ? 'bg-[#0C5CA4] text-white' : 'border border-[var(--border)] bg-[var(--surface)]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {notice && <p role="status" className="mb-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 p-3 text-sm font-bold text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="mb-4 rounded-xl bg-rose-50 dark:bg-rose-950/30 p-3 text-sm font-bold text-[var(--danger)]">{error}</p>}

      {tab === 'overview' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="of-card p-5">
            <div className="text-xs text-[var(--muted)]">إجمالي العملاء</div>
            <div className="text-2xl font-extrabold font-mono-num mt-1">{fmtNum(kpis.totalClients)}</div>
            <div className="text-[11px] text-[var(--muted)]">معلّق: {fmtNum(kpis.pendingClients)}</div>
          </div>
          <div className="of-card p-5">
            <div className="text-xs text-[var(--muted)]">تذاكر دعم مفتوحة</div>
            <div className="text-2xl font-extrabold font-mono-num mt-1 text-amber-600">{fmtNum(kpis.openTickets)}</div>
            <div className="text-[11px] text-[var(--muted)]">إجمالي التذاكر: {fmtNum(kpis.totalTickets)}</div>
          </div>
          <div className="of-card p-5">
            <div className="text-xs text-[var(--muted)]">منتجات وطلبات للمراجعة</div>
            <div className="text-2xl font-extrabold font-mono-num mt-1">{fmtNum((kpis.pendingProducts || 0) + (kpis.pendingOrders || 0))}</div>
            <div className="text-[11px] text-[var(--muted)]">طلبات خبراء: {fmtNum(kpis.pendingServices)}</div>
          </div>
          <div className="of-card p-5">
            <div className="text-xs text-[var(--muted)]">إيرادات الاشتراكات</div>
            <div className="text-2xl font-extrabold font-mono-num mt-1 text-emerald-600">{fmtEGP(kpis.totalRevenue)}</div>
            <div className="text-[11px] text-[var(--muted)]">المشرفون النشطون: {fmtNum(kpis.activeModerators)} / {fmtNum(kpis.maxModerators || 3)}</div>
          </div>
        </div>
      )}

      {tab === 'readiness' && readiness && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="of-card p-5 space-y-2">
              <div className="flex justify-between items-center">
                <strong className="text-sm">البريد الإلكتروني (Email)</strong>
                <span className={`text-xs font-bold ${readiness.email.configured ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {readiness.email.configured ? `مفعّل (${readiness.email.provider})` : 'غير مضبوط'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void runAction(async () => {
                  const r = await api.post<{ ok?: boolean; error?: string; provider?: string }>('/api/owner/mail/test', {});
                  if (r.ok === false) {
                    throw new ApiError(500, r.error || 'فشل إرسال البريد الاختباري — تحقق من إعدادات المزوّد');
                  }
                }, 'تم إرسال بريد اختباري بنجاح ✓', false)}
                className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold"
              >
                اختبار البريد الآن
              </button>
            </div>

            <div className="of-card p-5 space-y-2">
              <div className="flex justify-between items-center">
                <strong className="text-sm">رسائل SMS OTP</strong>
                <span className={`text-xs font-bold ${readiness.sms.configured ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {readiness.sms.configured ? `مفعّل (${readiness.sms.provider})` : 'غير مضبوط'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void runAction(async () => {
                  const r = await api.post<{ ok?: boolean; error?: string; provider?: string }>('/api/owner/sms/test', {});
                  if (r.ok === false) {
                    throw new ApiError(500, r.error || 'فشل إرسال رسالة SMS الاختبارية — تحقق من إعدادات المزوّد');
                  }
                }, 'تم إرسال رسالة SMS اختبارية بنجاح ✓', false)}
                className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold"
              >
                اختبار SMS
              </button>
            </div>

            <div className="of-card p-5 space-y-2">
              <div className="flex justify-between items-center">
                <strong className="text-sm">بوابة الدفع كاشير (Kashier)</strong>
                <span className={`text-xs font-bold ${readiness.kashier.configured ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {readiness.kashier.configured ? `${readiness.kashier.mode}` : readiness.kashier.provider}
                </span>
              </div>
              <div className="text-[11px] font-mono-num text-[var(--muted)] break-all" dir="ltr">
                Webhook: {readiness.kashier.webhookUrl}
              </div>
              <button type="button" onClick={() => void runAction(async () => { await api.post('/api/owner/payments/reconcile', {}); }, 'تم تنفيذ مطابقة المدفوعات المعلقة', false)} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold">
                مطابقة المدفوعات المعلقة
              </button>
            </div>

            <div className="of-card p-5 space-y-2">
              <div className="flex justify-between items-center">
                <strong className="text-sm">الذكاء الاصطناعي (Gemini)</strong>
                <span className={`text-xs font-bold ${readiness.gemini.configured ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {readiness.gemini.configured ? readiness.gemini.model : 'غير مضبوط'}
                </span>
              </div>
              <button type="button" onClick={() => void runAction(async () => {
                const r = await api.post<{ ok?: boolean; error?: string; reply?: string }>('/api/owner/ai/test', {});
                if (!r.ok) throw new ApiError(500, r.error || 'فشل اختبار AI');
              }, 'نجح الاتصال بنموذج Gemini ✓', false)} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold">
                اختبار الذكاء الاصطناعي
              </button>
            </div>

            <div className="of-card p-5 space-y-2">
              <div className="flex justify-between items-center">
                <strong className="text-sm">النسخ الاحتياطي و S3</strong>
                <span className={`text-xs font-bold ${readiness.backup.s3Configured ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {readiness.backup.s3Configured ? 'S3 مضبوط' : 'محلي فقط'}
                </span>
              </div>
              <div className="text-xs text-[var(--muted)]">
                التشفير: {readiness.backup.encryptionConfigured ? 'AES-256 ✓' : 'غير مفعّل'} · الحالة: {readiness.backup.lastUploadStatus}
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => void runAction(async () => {
                  const r = await api.post<{ ok?: boolean; error?: string }>('/api/owner/backups/test-s3', {});
                  if (!r.ok) throw new ApiError(500, r.error || 'فشل الاتصال بـ S3');
                }, 'نجح اختبار اتصال S3 ✓')} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold">
                  اختبار S3
                </button>
                <button type="button" onClick={() => void runAction(async () => { await api.post('/api/owner/backup', {}); }, 'تم إنشاء نسخة احتياطية جديدة ✓')} className="rounded-lg bg-[#0C5CA4] px-3 py-1.5 text-xs font-bold text-white">
                  نسخة الآن
                </button>
              </div>
            </div>

            <div className="of-card p-5 space-y-2">
              <div className="flex justify-between items-center">
                <strong className="text-sm">Turnstile والتنبيهات الأمنية</strong>
                <span className={`text-xs font-bold ${readiness.turnstile.enabled ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {readiness.turnstile.enabled ? 'Turnstile مفعّل' : 'Turnstile غير مضبوط'}
                </span>
              </div>
              <div className="text-xs text-[var(--muted)]">
                Webhook التنبيهات: {readiness.alerts.webhookConfigured ? 'مضبوط ✓' : 'بريد/سجل داخلي فقط'}
              </div>
              <button type="button" onClick={() => void runAction(async () => { await api.post('/api/owner/alerts/test', {}); }, 'تم إرسال تنبيه أمني اختباري بنجاح ✓')} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold">
                اختبار التنبيهات الأمنية
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === 'clients' && (
        <div className="space-y-4">
          <form onSubmit={(e) => { e.preventDefault(); void loadTab('clients', clientQuery); }} className="flex gap-2 max-w-lg">
            <input
              aria-label="البحث عن عميل"
              className="of-input"
              placeholder="ابحث بالاسم أو المتجر أو البريد أو الهاتف أو الرقم الضريبي..."
              value={clientQuery}
              onChange={(e) => setClientQuery(e.target.value)}
            />
            <button type="submit" className="rounded-xl bg-[#0C5CA4] px-5 text-xs font-bold text-white shrink-0">بحث</button>
          </form>
          <div className="of-card overflow-x-auto">
            <table className="w-full text-sm text-right">
              <thead className="bg-[var(--surface-alt)] text-xs">
                <tr>
                  <th className="p-3">المتجر</th>
                  <th className="p-3">التواصل</th>
                  <th className="p-3">الباقة</th>
                  <th className="p-3">الحالة</th>
                  <th className="p-3">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {clients.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="p-6 text-center text-xs text-[var(--muted)]">لا يوجد عملاء مطابقون للبحث حاليًا.</td>
                  </tr>
                ) : (
                  clients.map((c) => (
                    <tr key={c.id}>
                      <td className="p-3 font-bold">{c.storeName}</td>
                      <td className="p-3 text-xs" dir="ltr">{c.email || c.phone}</td>
                      <td className="p-3">{c.planName || formatPlanAr(c.plan)}</td>
                      <td className="p-3">{formatAccountStatusAr(c.status)}</td>
                      <td className="p-3 flex flex-wrap gap-1.5">
                        <button type="button" onClick={() => void openClientDetail(c.id)} className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-bold">
                          التفاصيل والباقة
                        </button>
                        <button type="button" onClick={() => void startImpersonation(c)} className="rounded-lg border border-[#0C5CA4]/40 px-2.5 py-1 text-xs font-bold text-[#0C5CA4] dark:text-sky-400">
                          معاينة (قراءة فقط)
                        </button>
                        {c.status !== 'active' && (
                          <button type="button" onClick={() => void runAction(async () => { await api.post(`/api/owner/clients/${c.id}/approve`, {}); }, 'تم تفعيل حساب العميل ✓')} className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-bold text-white">
                            تفعيل
                          </button>
                        )}
                        {c.status === 'pending' && (
                          <button type="button" onClick={() => { setRejectModalClient(c); setRejectReason(''); }} className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-bold text-white">
                            رفض
                          </button>
                        )}
                        {c.status === 'active' && (
                          <button
                            type="button"
                            onClick={() => setConfirmState({
                              title: `تعليق حساب المتجر: ${c.storeName}`,
                              description: 'سيتم إيقاف دخول التاجر وإنهاء جلساته النشطة فورًا حتى تعيد تفعيله.',
                              confirmLabel: 'تأكيد التعليق',
                              destructive: true,
                              run: async () => {
                                await api.post(`/api/owner/clients/${c.id}/status`, { status: 'suspended', reason: 'إيقاف إداري' });
                              },
                              successMsg: 'تم تعليق الحساب بنجاح'
                            })}
                            className="rounded-lg border border-rose-500/40 px-2.5 py-1 text-xs font-bold text-rose-600"
                          >
                            تعليق
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {loadingClientDetail && (
            <div className="of-card p-5 text-sm text-[var(--muted)]">جارٍ تحميل تفاصيل المتجر...</div>
          )}

          {selectedClient && (
            <section className="of-card p-6 space-y-5 border-2 border-[#0C5CA4]/30">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-lg font-extrabold">{selectedClient.client.storeName}</h3>
                  <div className="text-xs text-[var(--muted)]">
                    {selectedClient.client.fullName} · <span dir="ltr">{selectedClient.client.email || selectedClient.client.phone}</span> · الحالة: <strong>{formatAccountStatusAr(selectedClient.client.status)}</strong>
                  </div>
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => void startImpersonation(selectedClient.client)} className="rounded-lg bg-[#0C5CA4] px-3 py-1.5 text-xs font-bold text-white">
                    دخول معاينة قراءة فقط
                  </button>
                  <button type="button" onClick={() => setSelectedClient(null)} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold">
                    إغلاق
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                  <div className="text-[11px] text-[var(--muted)]">المنتجات</div>
                  <div className="text-lg font-extrabold font-mono-num">{fmtNum(selectedClient.counts?.products ?? selectedClient.client.productsCount)}</div>
                </div>
                <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                  <div className="text-[11px] text-[var(--muted)]">الطلبات</div>
                  <div className="text-lg font-extrabold font-mono-num">{fmtNum(selectedClient.counts?.orders ?? selectedClient.client.ordersCount)}</div>
                </div>
                <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                  <div className="text-[11px] text-[var(--muted)]">الباقة الحالية</div>
                  <div className="text-sm font-extrabold">{selectedClient.client.planName || formatPlanAr(selectedClient.client.plan)}</div>
                </div>
                <div className="rounded-xl bg-[var(--surface-alt)] p-3">
                  <div className="text-[11px] text-[var(--muted)]">إجمالي المدفوع</div>
                  <div className="text-lg font-extrabold font-mono-num text-emerald-600">{fmtEGP(selectedClient.client.totalPaid)}</div>
                </div>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void runAction(async () => {
                    await api.post(`/api/owner/clients/${selectedClient.client.id}/plan`, planForm);
                    await openClientDetail(selectedClient.client.id);
                  }, 'تم تحديث باقة التاجر بنجاح ✓');
                }}
                className="rounded-xl border border-[var(--border)] p-4 flex flex-wrap items-end gap-3"
              >
                <div>
                  <label htmlFor="owner-client-plan" className="text-xs font-bold block mb-1">تغيير الباقة</label>
                  <select id="owner-client-plan" className="of-input" value={planForm.plan} onChange={(e) => setPlanForm((p) => ({ ...p, plan: e.target.value }))}>
                    <option value="free">مجانية (Free)</option>
                    <option value="pro">احترافية (Pro)</option>
                    <option value="business">أعمال (Business)</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="owner-client-cycle" className="text-xs font-bold block mb-1">دورة الفوترة</label>
                  <select id="owner-client-cycle" className="of-input" value={planForm.cycle} onChange={(e) => setPlanForm((p) => ({ ...p, cycle: e.target.value }))}>
                    <option value="monthly">شهري (30 يومًا)</option>
                    <option value="yearly">سنوي (365 يومًا)</option>
                  </select>
                </div>
                <button type="submit" className="rounded-xl bg-[#0C5CA4] px-4 py-2.5 text-xs font-bold text-white">
                  حفظ الباقة
                </button>
              </form>

              {selectedClient.payments && selectedClient.payments.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-xs font-extrabold">آخر المدفوعات ({selectedClient.payments.length})</h4>
                  <div className="space-y-1.5">
                    {selectedClient.payments.slice(0, 5).map((p) => (
                      <div key={p.id} className="rounded-lg border border-[var(--border)] px-3 py-2 flex justify-between text-xs">
                        <span className="font-mono-num" dir="ltr">{p.txRef}</span>
                        <span>{formatPlanAr(p.plan)} · {fmtEGP(p.amount)} · <strong>{formatPaymentStatusAr(p.status)}</strong></span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {tab === 'moderators' && (
        <div className="space-y-6">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.post('/api/owner/moderators', modForm);
                setModForm({ fullName: '', email: '', phone: '', password: '' });
              }, 'تم إنشاء حساب المشرف بنجاح ✓');
            }}
            className="of-card p-5 grid grid-cols-1 md:grid-cols-5 gap-3 items-start"
          >
            <div>
              <label htmlFor="mod-name" className="text-xs font-bold block mb-1">اسم المشرف</label>
              <input id="mod-name" className="of-input" value={modForm.fullName} onChange={(e) => setModForm((p) => ({ ...p, fullName: e.target.value }))} required />
            </div>
            <div>
              <label htmlFor="mod-email" className="text-xs font-bold block mb-1">البريد الإلكتروني</label>
              <input id="mod-email" type="email" dir="ltr" className="of-input" value={modForm.email} onChange={(e) => setModForm((p) => ({ ...p, email: e.target.value }))} required />
            </div>
            <div>
              <label htmlFor="mod-phone" className="text-xs font-bold block mb-1">الموبايل</label>
              <input id="mod-phone" dir="ltr" className="of-input" value={modForm.phone} onChange={(e) => setModForm((p) => ({ ...p, phone: e.target.value }))} required />
            </div>
            <div>
              <label htmlFor="mod-password" className="text-xs font-bold block mb-1">كلمة المرور</label>
              <input
                id="mod-password"
                type="password"
                dir="ltr"
                minLength={12}
                aria-describedby="mod-password-hint"
                className="of-input"
                value={modForm.password}
                onChange={(e) => setModForm((p) => ({ ...p, password: e.target.value }))}
                required
              />
              <span id="mod-password-hint" className="text-[10px] text-[var(--muted)] block mt-0.5">
                ١٢ حرفًا على الأقل (أحرف وأرقام ورموز)
              </span>
            </div>
            <button type="submit" disabled={moderators.length >= 3} className="md:mt-5 rounded-xl bg-[#0C5CA4] py-2.5 text-xs font-bold text-white disabled:opacity-50">
              + إضافة مشرف ({moderators.length}/3)
            </button>
          </form>

          <div className="space-y-3">
            {moderators.length === 0 ? (
              <div className="of-card p-6 text-center text-xs text-[var(--muted)]">لا يوجد مشرفون مسجّلون حاليًا.</div>
            ) : (
              moderators.map((m) => (
                <div key={m.id} className="of-card p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-extrabold">
                        {m.fullName} <span className="text-xs text-[var(--muted)]">({formatAccountStatusAr(m.status)})</span>
                      </div>
                      <div className="text-xs text-[var(--muted)]" dir="ltr">
                        {m.email} · {m.phone} · 2FA: {m.totpEnabled ? 'مفعّل ✓' : 'مطلوب'}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void runAction(async () => {
                          await api.post(`/api/owner/moderators/${m.id}/status`, { status: m.status === 'active' ? 'suspended' : 'active' });
                        }, 'تم تحديث حالة المشرف')}
                        className="rounded-lg border border-[var(--border)] px-3 py-1 text-xs font-bold"
                      >
                        {m.status === 'active' ? 'إيقاف مؤقت' : 'إعادة تفعيل'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmState({
                          title: `إعادة تعيين 2FA للمشرف: ${m.fullName}`,
                          description: 'سيتم إلغاء مفتاح المصادقة الثنائية الحالي وإنهاء جلسات المشرف لإلزامه بإعداد 2FA جديد عند الدخول التالي.',
                          confirmLabel: 'إعادة تعيين 2FA',
                          destructive: true,
                          run: async () => {
                            await api.post(`/api/owner/moderators/${m.id}/reset-2fa`, {});
                          },
                          successMsg: 'تمت إعادة تعيين المصادقة الثنائية للمشرف بنجاح ✓'
                        })}
                        className="rounded-lg border border-amber-500/40 px-3 py-1 text-xs font-bold text-amber-700 dark:text-amber-300"
                      >
                        إعادة تعيين 2FA
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmState({
                          title: `حذف المشرف: ${m.fullName}`,
                          description: 'سيتم حذف حساب المشرف نهائيًا ولا يمكن التراجع عن هذا الإجراء.',
                          confirmLabel: 'تأكيد الحذف',
                          destructive: true,
                          run: async () => {
                            await api.del(`/api/owner/moderators/${m.id}`);
                          },
                          successMsg: 'تم حذف المشرف نهائيًا'
                        })}
                        className="rounded-lg bg-rose-600 px-3 py-1 text-xs font-bold text-white"
                      >
                        حذف
                      </button>
                    </div>
                  </div>
                  {permMeta.length > 0 && (
                    <div className="flex flex-wrap gap-3 pt-2 border-t border-[var(--border)]">
                      {permMeta.map((pm) => (
                        <label key={pm.key} className="flex items-center gap-1.5 text-xs cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(m.permissions?.[pm.key])}
                            onChange={(e) => {
                              const nextPerms = { ...m.permissions, [pm.key]: e.target.checked };
                              void runAction(async () => {
                                await api.post(`/api/owner/moderators/${m.id}/permissions`, { permissions: nextPerms });
                              }, 'تم تحديث صلاحيات المشرف ✓');
                            }}
                          />
                          <span>{pm.label}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {tab === 'approvals' && (
        <div className="space-y-3">
          {approvals.length === 0 ? (
            <div className="of-card p-6 text-sm text-[var(--muted)]">لا توجد منتجات أو طلبات بانتظار الاعتماد حاليًا.</div>
          ) : (
            approvals.map((item) => (
              <div key={`${item.type}-${item.id}`} className="of-card p-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-extrabold">
                    {item.type === 'product' ? `منتج: ${item.name}` : `طلب #${item.id}: ${item.customer}`}
                  </div>
                  <div className="text-xs text-[var(--muted)]">المتجر: {item.storeName || '—'}</div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void runAction(async () => { await api.post(`/api/admin/approvals/${item.type}/${item.id}/approve`, {}); }, 'تم الاعتماد بنجاح ✓')}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white"
                  >
                    اعتماد
                  </button>
                  <button
                    type="button"
                    onClick={() => { setRejectApprovalItem(item); setRejectApprovalReason(''); }}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white"
                  >
                    رفض
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'payments' && (
        <div className="space-y-6">
          <div className="flex justify-between items-center">
            <h2 className="font-extrabold text-base">المدفوعات والاشتراكات</h2>
            <button type="button" onClick={() => void runAction(async () => { await api.post('/api/owner/payments/reconcile', {}); }, 'تمت مطابقة المدفوعات المعلقة ✓')} className="rounded-xl bg-[#0C5CA4] px-4 py-2 text-xs font-bold text-white">
              مطابقة المدفوعات المعلقة
            </button>
          </div>
          <div className="of-card overflow-x-auto">
            <table className="w-full text-sm text-right">
              <thead className="bg-[var(--surface-alt)] text-xs">
                <tr>
                  <th className="p-3">المرجع</th>
                  <th className="p-3">المتجر</th>
                  <th className="p-3">الباقة</th>
                  <th className="p-3">المبلغ</th>
                  <th className="p-3">الحالة</th>
                  <th className="p-3">التاريخ</th>
                  <th className="p-3">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {payments.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-6 text-center text-xs text-[var(--muted)]">لا توجد مدفوعات مسجّلة حاليًا.</td>
                  </tr>
                ) : (
                  payments.map((p) => (
                    <tr key={p.id}>
                      <td className="p-3 font-mono-num text-xs" dir="ltr">{p.txRef}</td>
                      <td className="p-3 font-bold">{p.storeName || '—'}</td>
                      <td className="p-3">{formatPlanAr(p.plan)}</td>
                      <td className="p-3 font-mono-num font-bold">{fmtEGP(p.amount)}</td>
                      <td className="p-3">{formatPaymentStatusAr(p.status)}</td>
                      <td className="p-3 text-xs text-[var(--muted)]">{fmtDate(p.createdAt)}</td>
                      <td className="p-3 flex flex-wrap gap-1.5">
                        {(p.status === 'pending' || p.status === 'review') && (
                          <>
                            <button
                              type="button"
                              onClick={() => void runAction(async () => {
                                await api.post(`/api/owner/payments/${p.id}/review`, { decision: 'approve' });
                              }, `تم اعتماد الدفعة #${p.txRef} وتفعيل الباقة ✓`)}
                              className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-bold text-white"
                            >
                              اعتماد
                            </button>
                            <button
                              type="button"
                              onClick={() => { setRejectPaymentRow(p); setRejectPaymentReason(''); }}
                              className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-bold text-white"
                            >
                              رفض
                            </button>
                          </>
                        )}
                        {p.status === 'paid' && (
                          <button
                            type="button"
                            onClick={() => { setRefundModalPayment(p); setRefundReason('استرداد بناءً على طلب العميل'); setRefundDowngrade(true); }}
                            className="rounded-lg border border-rose-500/40 px-2.5 py-1 text-xs font-bold text-rose-600"
                          >
                            استرداد
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <section className="of-card p-5 space-y-4">
            <h3 className="font-extrabold text-sm">إدارة كوبونات الخصم</h3>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runAction(async () => {
                  await api.post('/api/owner/coupons', {
                    code: couponForm.code,
                    type: couponForm.type,
                    value: Number(couponForm.value),
                    desc: couponForm.desc
                  });
                  setCouponForm({ code: '', type: 'pct', value: '15', desc: '' });
                }, 'تم إنشاء الكوبون بنجاح ✓');
              }}
              className="grid grid-cols-1 md:grid-cols-5 gap-2"
            >
              <input aria-label="كود الكوبون" className="of-input" dir="ltr" placeholder="كود مثل SAVE20" value={couponForm.code} onChange={(e) => setCouponForm((p) => ({ ...p, code: e.target.value }))} required />
              <select aria-label="نوع الخصم" className="of-input" value={couponForm.type} onChange={(e) => setCouponForm((p) => ({ ...p, type: e.target.value as 'pct' | 'fixed' }))}>
                <option value="pct">نسبة مئوية (%)</option>
                <option value="fixed">مبلغ ثابت (ج.م)</option>
              </select>
              <input aria-label="قيمة الخصم" type="number" className="of-input" placeholder="القيمة" value={couponForm.value} onChange={(e) => setCouponForm((p) => ({ ...p, value: e.target.value }))} required />
              <input aria-label="وصف الكوبون" className="of-input" placeholder="وصف اختياري" value={couponForm.desc} onChange={(e) => setCouponForm((p) => ({ ...p, desc: e.target.value }))} />
              <button type="submit" className="rounded-xl bg-[#0C5CA4] py-2.5 text-xs font-bold text-white">+ إضافة كوبون</button>
            </form>
            <div className="space-y-2">
              {coupons.length === 0 ? (
                <p className="text-xs text-[var(--muted)] text-center py-3">لا توجد كوبونات خصم بعد.</p>
              ) : (
                coupons.map((cp) => (
                  <div key={cp.id} className="rounded-xl border border-[var(--border)] p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div>
                      <strong dir="ltr" className="font-mono-num">{cp.code}</strong> ·{' '}
                      <span className="font-mono-num font-bold">
                        {cp.type === 'pct' ? `${cp.value}%` : fmtEGP(cp.value)}
                      </span>
                      {cp.desc ? ` · ${cp.desc}` : ''} ·{' '}
                      <span className={cp.active ? 'text-emerald-600 font-bold' : 'text-[var(--muted)] font-bold'}>
                        {cp.active ? 'نشط' : 'متوقف'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void runAction(async () => {
                          await api.put(`/api/owner/coupons/${cp.id}`, { active: !cp.active });
                        }, cp.active ? 'تم إيقاف الكوبون' : 'تم تفعيل الكوبون ✓')}
                        className="rounded-lg border border-[var(--border)] px-2.5 py-1 font-bold"
                      >
                        {cp.active ? 'إيقاف' : 'تفعيل'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditCoupon({
                          id: cp.id,
                          code: cp.code,
                          type: cp.type,
                          value: String(cp.value),
                          desc: cp.desc || '',
                          active: cp.active
                        })}
                        className="rounded-lg border border-[var(--border)] px-2.5 py-1 font-bold"
                      >
                        تعديل
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmState({
                          title: `حذف الكوبون: ${cp.code}`,
                          description: 'هل أنت متأكد من حذف هذا الكوبون نهائيًا؟',
                          confirmLabel: 'تأكيد الحذف',
                          destructive: true,
                          run: async () => {
                            await api.del(`/api/owner/coupons/${cp.id}`);
                          },
                          successMsg: 'تم حذف الكوبون'
                        })}
                        className="rounded-lg border border-rose-500/40 px-2.5 py-1 text-rose-600 font-bold"
                      >
                        حذف
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}

      {tab === 'security' && (
        <div className="space-y-3">
          <div className="flex justify-end">
            <button type="button" onClick={() => void runAction(async () => { await api.post('/api/owner/alerts/test', {}); }, 'تم إرسال تنبيه أمني اختباري ✓')} className="rounded-xl bg-[#0C5CA4] px-4 py-2 text-xs font-bold text-white">
              إرسال تنبيه اختباري
            </button>
          </div>
          {secEvents.length === 0 ? (
            <div className="of-card p-6 text-center text-xs text-[var(--muted)]">لا توجد تنبيهات أمنية مسجّلة حاليًا.</div>
          ) : (
            secEvents.map((ev) => (
              <div key={ev.id} className="of-card p-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-extrabold text-sm">[{ev.severity.toUpperCase()}] {ev.title}</div>
                  <div className="text-xs text-[var(--muted)]">{fmtDate(ev.createdAt)} {ev.acknowledgedAt ? `· تم الإقرار في ${fmtDate(ev.acknowledgedAt)}` : '· غير مقروء'}</div>
                </div>
                {!ev.acknowledgedAt && (
                  <button type="button" onClick={() => void runAction(async () => { await api.post(`/api/owner/security/${ev.id}/ack`, {}); }, 'تم الإقرار بالتنبيه الأمني ✓')} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white">
                    إقرار بالعلم
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'pii' && (
        <div className="space-y-4">
          <div className="flex justify-between items-center gap-2 flex-wrap">
            <h2 className="font-extrabold text-base">سجل الوصول إلى البيانات الشخصية (Amazon DPP / القانون 151/2020)</h2>
            <button type="button" onClick={() => void handleExportPiiCsv()} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-xs font-bold">
              📥 تصدير CSV
            </button>
          </div>
          <div className="of-card overflow-x-auto">
            <table className="w-full text-sm text-right">
              <thead className="bg-[var(--surface-alt)] text-xs">
                <tr>
                  <th className="p-3">المنفّذ</th>
                  <th className="p-3">الإجراء</th>
                  <th className="p-3">العدد</th>
                  <th className="p-3">IP</th>
                  <th className="p-3">التاريخ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {piiLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="p-6 text-center text-xs text-[var(--muted)]">لا توجد سجلات وصول إلى البيانات الشخصية بعد.</td>
                  </tr>
                ) : (
                  piiLogs.map((l) => (
                    <tr key={l.id}>
                      <td className="p-3 font-bold">{l.actorName || '—'} ({ROLE_LABELS[l.actorRole] || l.actorRole || '—'})</td>
                      <td className="p-3 text-xs">{formatAuditActionAr(l.action)}</td>
                      <td className="p-3 font-mono-num">{fmtNum(l.count)}</td>
                      <td className="p-3 font-mono-num text-xs" dir="ltr">{l.ip || '—'}</td>
                      <td className="p-3 text-xs text-[var(--muted)]">{fmtDate(l.createdAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'tickets' && (
        <div className="space-y-3">
          {tickets.length === 0 ? (
            <div className="of-card p-6 text-center text-xs text-[var(--muted)]">لا توجد تذاكر دعم فني حاليًا.</div>
          ) : (
            tickets.map((t) => (
              <div key={t.id} className="of-card p-5 space-y-3">
                <div className="flex justify-between gap-2">
                  <div>
                    <div className="font-extrabold">#{t.id} — {t.subject}</div>
                    <div className="text-xs text-[var(--muted)]">{t.storeName || t.name || 'زائر'} · {fmtDate(t.createdAt)}</div>
                  </div>
                  <span className="text-xs font-bold">{formatTicketStatusAr(t.status)}</span>
                </div>
                <p className="text-sm">{t.message}</p>
                {t.reply && <p className="text-xs text-emerald-700 dark:text-emerald-300 font-bold">الرد السابق: {t.reply}</p>}
                <div className="flex gap-2">
                  <input
                    aria-label={`الرد على التذكرة #${t.id}`}
                    className="of-input"
                    placeholder="اكتب ردك للتاجر..."
                    value={replyText[t.id] || ''}
                    onChange={(e) => setReplyText((prev) => ({ ...prev, [t.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    onClick={() => void handleSendTicketReply(t.id)}
                    className="rounded-xl bg-[#0C5CA4] px-4 text-xs font-bold text-white shrink-0"
                  >
                    إرسال الرد
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'services' && (
        <div className="space-y-3">
          {services.length === 0 ? (
            <div className="of-card p-6 text-center text-xs text-[var(--muted)]">لا توجد طلبات خدمات خبراء حاليًا.</div>
          ) : (
            services.map((s) => (
              <div key={s.id} className="of-card p-5 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="font-extrabold">#{s.id} — {s.serviceTitle || s.service_title}</div>
                    <div className="text-xs text-[var(--muted)]">
                      {s.storeName} · <span className="font-mono-num" dir="ltr">{s.refCode || s.ref_code}</span> · الحالة: <strong>{formatTicketStatusAr(s.status)}</strong>
                    </div>
                    {s.notes && <p className="text-xs mt-1">{s.notes}</p>}
                    {(s.adminNotes || s.admin_notes) && (
                      <p className="text-xs text-emerald-700 dark:text-emerald-300 mt-1">
                        ملاحظة سابقة: {s.adminNotes || s.admin_notes}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 items-center">
                  <input
                    aria-label={`ملاحظة إدارية لطلب الخدمة #${s.id}`}
                    className="of-input flex-1 min-w-[200px] text-xs"
                    placeholder="أضف ملاحظة إدارية للتاجر (اختياري)..."
                    value={serviceAdminNotes[s.id] ?? (s.adminNotes || s.admin_notes || '')}
                    onChange={(e) => setServiceAdminNotes((prev) => ({ ...prev, [s.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    onClick={() => void runAction(async () => {
                      const note = (serviceAdminNotes[s.id] || '').trim();
                      await api.post(`/api/owner/services/${s.id}/status`, { status: 'in_progress', adminNotes: note });
                    }, 'تم تحديث الحالة إلى قيد التنفيذ ✓')}
                    className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs font-bold shrink-0"
                  >
                    بدء التنفيذ
                  </button>
                  <button
                    type="button"
                    onClick={() => void runAction(async () => {
                      const note = (serviceAdminNotes[s.id] || '').trim();
                      await api.post(`/api/owner/services/${s.id}/status`, { status: 'completed', adminNotes: note });
                    }, 'تم تحديد الطلب كمكتمل ✓')}
                    className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-bold text-white shrink-0"
                  >
                    مكتمل
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => { await api.put('/api/owner/settings', platSettings); }, 'تم حفظ إعدادات المنصة بنجاح ✓');
            }}
            className="of-card p-6 space-y-3"
          >
            <h2 className="font-extrabold text-base">إعدادات المنصة العامة</h2>
            <div>
              <label htmlFor="plat-name" className="text-xs font-bold block mb-1">اسم المنصة</label>
              <input id="plat-name" className="of-input" value={platSettings.platform_name || ''} onChange={(e) => setPlatSettings((p) => ({ ...p, platform_name: e.target.value }))} />
            </div>
            <div>
              <label htmlFor="plat-legal" className="text-xs font-bold block mb-1">الاسم القانوني</label>
              <input id="plat-legal" className="of-input" value={platSettings.platform_legal_name || ''} onChange={(e) => setPlatSettings((p) => ({ ...p, platform_legal_name: e.target.value }))} />
            </div>
            <div>
              <label htmlFor="plat-tax" className="text-xs font-bold block mb-1">الرقم الضريبي للمنصة</label>
              <input id="plat-tax" className="of-input" dir="ltr" value={platSettings.platform_tax_id || ''} onChange={(e) => setPlatSettings((p) => ({ ...p, platform_tax_id: e.target.value }))} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="plat-support-email" className="text-xs font-bold block mb-1">بريد الدعم العام</label>
                <input id="plat-support-email" type="email" dir="ltr" className="of-input" value={platSettings.support_email || ''} onChange={(e) => setPlatSettings((p) => ({ ...p, support_email: e.target.value }))} />
              </div>
              <div>
                <label htmlFor="plat-support-phone" className="text-xs font-bold block mb-1">هاتف الدعم العام</label>
                <input id="plat-support-phone" dir="ltr" className="of-input" value={platSettings.support_phone || ''} onChange={(e) => setPlatSettings((p) => ({ ...p, support_phone: e.target.value }))} />
              </div>
            </div>
            <div>
              <label htmlFor="plat-pii-days" className="text-xs font-bold block mb-1">مدة الاحتفاظ ببيانات المشترين PII (بالأيام)</label>
              <input id="plat-pii-days" type="number" className="of-input" value={platSettings.pii_retention_days || '30'} onChange={(e) => setPlatSettings((p) => ({ ...p, pii_retention_days: e.target.value }))} />
            </div>
            <div>
              <label htmlFor="plat-maintenance" className="text-xs font-bold block mb-1">إشعار الصيانة / الشريط العلوي (اتركه فارغًا لإخفائه)</label>
              <textarea
                id="plat-maintenance"
                rows={2}
                maxLength={240}
                className="of-input text-xs"
                placeholder="مثال: ستجرى صيانة مجدولة اليوم الساعة ٢ صباحًا لمدة ١٥ دقيقة."
                value={platSettings.maintenance_notice || ''}
                onChange={(e) => setPlatSettings((p) => ({ ...p, maintenance_notice: e.target.value }))}
              />
            </div>
            <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
              <input
                type="checkbox"
                checked={platSettings.registration_open !== '0'}
                onChange={(e) => setPlatSettings((p) => ({ ...p, registration_open: e.target.checked ? '1' : '0' }))}
              />
              <span>فتح التسجيل للحسابات والتجار الجدد</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
              <input
                type="checkbox"
                checked={platSettings.require_client_approval === '1'}
                onChange={(e) => setPlatSettings((p) => ({ ...p, require_client_approval: e.target.checked ? '1' : '0' }))}
              />
              <span>إلزام موافقة الإدارة قبل تفعيل التجار الجدد</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
              <input
                type="checkbox"
                checked={platSettings.require_email_verification === '1'}
                onChange={(e) => setPlatSettings((p) => ({ ...p, require_email_verification: e.target.checked ? '1' : '0' }))}
              />
              <span>إلزام توثيق البريد الإلكتروني قبل الدفع والربط</span>
            </label>
            <button type="submit" className="rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white">حفظ الإعدادات</button>
          </form>

          <section className="of-card p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-extrabold text-base">النسخ الاحتياطي المشفّر</h2>
              <div className="flex gap-2">
                <button type="button" onClick={() => void runAction(async () => {
                  const r = await api.post<{ ok?: boolean; error?: string }>('/api/owner/backups/test-s3', {});
                  if (!r.ok) throw new ApiError(500, r.error || 'فشل الاتصال بـ S3');
                }, 'نجح اختبار اتصال S3 ✓')} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold">
                  اختبار S3
                </button>
                <button type="button" onClick={() => void runAction(async () => { await api.post('/api/owner/backup', {}); }, 'تم إنشاء نسخة احتياطية جديدة ✓')} className="rounded-lg bg-[#0C5CA4] px-3 py-1.5 text-xs font-bold text-white">
                  إنشاء نسخة الآن
                </button>
              </div>
            </div>
            <div className="space-y-2">
              {backups.length === 0 ? (
                <p className="text-xs text-[var(--muted)]">لا توجد نسخ احتياطية محفوظة محليًا بعد.</p>
              ) : (
                backups.map((b, i) => (
                  <div key={b.filename || b.file || i} className="rounded-xl border border-[var(--border)] p-3 flex justify-between text-xs">
                    <span className="font-mono-num" dir="ltr">{b.filename || b.file}</span>
                    <span className="text-[var(--muted)]">{b.encrypted ? 'مشفّر ✓' : 'خام'} · {fmtDate(b.createdAt)}</span>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}

      {tab === 'audit' && (
        <div className="of-card overflow-x-auto">
          <table className="w-full text-sm text-right">
            <thead className="bg-[var(--surface-alt)] text-xs">
              <tr>
                <th className="p-3">المنفّذ</th>
                <th className="p-3">الدور</th>
                <th className="p-3">الإجراء</th>
                <th className="p-3">التاريخ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {audit.length === 0 ? (
                <tr>
                  <td colSpan={4} className="p-6 text-center text-xs text-[var(--muted)]">لا توجد أحداث مسجّلة في سجل المراقبة بعد.</td>
                </tr>
              ) : (
                audit.map((a) => (
                  <tr key={a.id}>
                    <td className="p-3 font-bold">{a.actorName}</td>
                    <td className="p-3 text-xs">{ROLE_LABELS[a.actorRole] || a.actorRole}</td>
                    <td className="p-3 text-xs">{formatAuditActionAr(a.action)}</td>
                    <td className="p-3 text-xs text-[var(--muted)]">{fmtDate(a.createdAt)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        description={confirmState?.description}
        confirmLabel={confirmState?.confirmLabel || 'تأكيد'}
        cancelLabel="إلغاء"
        destructive={confirmState?.destructive ?? true}
        onConfirm={() => {
          const action = confirmState;
          setConfirmState(null);
          if (action) void runAction(action.run, action.successMsg);
        }}
        onCancel={() => setConfirmState(null)}
      />

      <ModalDialog
        open={Boolean(rejectModalClient)}
        title={`رفض حساب المتجر: ${rejectModalClient?.storeName || ''}`}
        onClose={() => setRejectModalClient(null)}
        maxWidthClass="max-w-md"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!rejectModalClient) return;
            const target = rejectModalClient;
            const reason = rejectReason.trim();
            if (!reason) return;
            setRejectModalClient(null);
            void runAction(async () => {
              await api.post(`/api/owner/clients/${target.id}/reject`, { reason });
            }, 'تم رفض طلب العميل وإرسال الإشعار ✓');
          }}
          className="space-y-4"
        >
          <div>
            <label htmlFor="owner-reject-client-reason" className="text-xs font-bold block mb-1">سبب الرفض (سيظهر للتاجر في البريد)</label>
            <textarea
              id="owner-reject-client-reason"
              className="of-input min-h-[90px]"
              placeholder="مثال: بيانات السجل التجاري غير مكتملة..."
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setRejectModalClient(null)} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold">
              إلغاء
            </button>
            <button type="submit" className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white">
              تأكيد الرفض
            </button>
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(rejectApprovalItem)}
        title={`رفض ${rejectApprovalItem?.type === 'product' ? `منتج: ${rejectApprovalItem.name || ''}` : `طلب #${rejectApprovalItem?.id || ''}`}`}
        onClose={() => setRejectApprovalItem(null)}
        maxWidthClass="max-w-md"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!rejectApprovalItem) return;
            const target = rejectApprovalItem;
            const reason = rejectApprovalReason.trim();
            if (!reason) return;
            setRejectApprovalItem(null);
            void runAction(async () => {
              await api.post(`/api/admin/approvals/${target.type}/${target.id}/reject`, { reason });
            }, 'تم الرفض وإشعار التاجر');
          }}
          className="space-y-4"
        >
          <div>
            <label htmlFor="owner-reject-approval-reason" className="text-xs font-bold block mb-1">سبب الرفض (سيُرسل للتاجر)</label>
            <textarea
              id="owner-reject-approval-reason"
              className="of-input min-h-[90px]"
              placeholder="اكتب سبب الرفض بوضوح..."
              value={rejectApprovalReason}
              onChange={(e) => setRejectApprovalReason(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setRejectApprovalItem(null)} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold">
              إلغاء
            </button>
            <button type="submit" className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white">
              تأكيد الرفض
            </button>
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(rejectPaymentRow)}
        title={`رفض الدفعة #${rejectPaymentRow?.txRef || ''}`}
        onClose={() => setRejectPaymentRow(null)}
        maxWidthClass="max-w-md"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!rejectPaymentRow) return;
            const target = rejectPaymentRow;
            const reason = rejectPaymentReason.trim();
            if (!reason) return;
            setRejectPaymentRow(null);
            void runAction(async () => {
              await api.post(`/api/owner/payments/${target.id}/review`, { decision: 'reject', note: reason });
            }, `تم رفض الدفعة #${target.txRef}`);
          }}
          className="space-y-4"
        >
          <div>
            <label htmlFor="owner-reject-pay-reason" className="text-xs font-bold block mb-1">سبب رفض الدفعة</label>
            <textarea
              id="owner-reject-pay-reason"
              className="of-input min-h-[80px]"
              placeholder="مثال: لم يتم تأكيد التحويل لدى بوابة الدفع..."
              value={rejectPaymentReason}
              onChange={(e) => setRejectPaymentReason(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setRejectPaymentRow(null)} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold">
              إلغاء
            </button>
            <button type="submit" className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white">
              تأكيد الرفض
            </button>
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(refundModalPayment)}
        title={`تأكيد استرداد دفعة (${fmtEGP(refundModalPayment?.amount)})`}
        onClose={() => setRefundModalPayment(null)}
        maxWidthClass="max-w-md"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!refundModalPayment) return;
            const target = refundModalPayment;
            setRefundModalPayment(null);
            void runAction(async () => {
              await api.post(`/api/owner/payments/${target.id}/refund`, {
                reason: refundReason.trim(),
                downgrade: refundDowngrade
              });
            }, `تم تسجيل استرداد العملية #${target.txRef} بنجاح ✓`);
          }}
          className="space-y-4"
        >
          <p className="text-xs text-[var(--muted)]">
            المرجع: <span dir="ltr" className="font-mono-num">{refundModalPayment?.txRef}</span> — المتجر: {refundModalPayment?.storeName || '—'}
          </p>
          <div>
            <label htmlFor="owner-refund-reason" className="text-xs font-bold block mb-1">سبب الاسترداد</label>
            <input id="owner-refund-reason" className="of-input" value={refundReason} onChange={(e) => setRefundReason(e.target.value)} required autoFocus />
          </div>
          <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
            <input type="checkbox" checked={refundDowngrade} onChange={(e) => setRefundDowngrade(e.target.checked)} />
            <span>إرجاع المتجر للباقة المجانية (Free) فور الاسترداد</span>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setRefundModalPayment(null)} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold">
              إلغاء
            </button>
            <button type="submit" className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white">
              تأكيد الاسترداد
            </button>
          </div>
        </form>
      </ModalDialog>

      <ModalDialog
        open={Boolean(editCoupon)}
        title={`تعديل الكوبون: ${editCoupon?.code || ''}`}
        onClose={() => setEditCoupon(null)}
        maxWidthClass="max-w-md"
      >
        {editCoupon && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const target = editCoupon;
              setEditCoupon(null);
              void runAction(async () => {
                await api.put(`/api/owner/coupons/${target.id}`, {
                  type: target.type,
                  value: Number(target.value),
                  desc: target.desc.trim(),
                  active: target.active
                });
              }, `تم تحديث الكوبون ${target.code} بنجاح ✓`);
            }}
            className="space-y-3"
          >
            <div>
              <label htmlFor="edit-cp-type" className="text-xs font-bold block mb-1">نوع الخصم</label>
              <select
                id="edit-cp-type"
                className="of-input"
                value={editCoupon.type}
                onChange={(e) => setEditCoupon((p) => (p ? { ...p, type: e.target.value as 'pct' | 'fixed' } : p))}
              >
                <option value="pct">نسبة مئوية (%)</option>
                <option value="fixed">مبلغ ثابت (ج.م)</option>
              </select>
            </div>
            <div>
              <label htmlFor="edit-cp-value" className="text-xs font-bold block mb-1">القيمة</label>
              <input
                id="edit-cp-value"
                type="number"
                min={1}
                className="of-input font-mono-num"
                value={editCoupon.value}
                onChange={(e) => setEditCoupon((p) => (p ? { ...p, value: e.target.value } : p))}
                required
              />
            </div>
            <div>
              <label htmlFor="edit-cp-desc" className="text-xs font-bold block mb-1">الوصف</label>
              <input
                id="edit-cp-desc"
                className="of-input"
                value={editCoupon.desc}
                onChange={(e) => setEditCoupon((p) => (p ? { ...p, desc: e.target.value } : p))}
              />
            </div>
            <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
              <input
                type="checkbox"
                checked={editCoupon.active}
                onChange={(e) => setEditCoupon((p) => (p ? { ...p, active: e.target.checked } : p))}
              />
              <span>الكوبون نشط وقابل للاستخدام</span>
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setEditCoupon(null)} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold">
                إلغاء
              </button>
              <button type="submit" className="rounded-xl bg-[#0C5CA4] px-4 py-2 text-xs font-bold text-white">
                حفظ التغييرات
              </button>
            </div>
          </form>
        )}
      </ModalDialog>
    </AppShell>
  );
}
