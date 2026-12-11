'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { api, ApiError } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtDate, formatTicketStatusAr } from '@/lib/format';
import type { ServiceRequest, SupportTicket } from '@/lib/types';

interface ExpertServiceMeta {
  key: string;
  title: string;
  short?: string;
  sla?: string;
}

export default function ServicesAndSupportPage() {
  const { data: boot, error: bootError, reload: reloadBoot } = useBootstrap();
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [requests, setRequests] = useState<ServiceRequest[]>([]);
  const [serviceOptions, setServiceOptions] = useState<ExpertServiceMeta[]>([]);
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [serviceKey, setServiceKey] = useState('');
  const [serviceNotes, setServiceNotes] = useState('');
  const [sendingTicket, setSendingTicket] = useState(false);
  const [sendingService, setSendingService] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function loadAll() {
    try {
      const [tRes, sRes] = await Promise.all([
        api.get<{ tickets?: SupportTicket[] }>('/api/support/tickets'),
        api.get<{ services?: ExpertServiceMeta[]; requests?: ServiceRequest[] }>('/api/services/requests')
      ]);
      setTickets(tRes.tickets || []);
      setRequests(sRes.requests || []);
      if (sRes.services && sRes.services.length > 0) {
        setServiceOptions(sRes.services);
        setServiceKey((prev) => prev || sRes.services![0].key);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تحميل البيانات');
    }
  }

  useEffect(() => {
    if (boot?.me) void loadAll();
  }, [boot?.me]);

  async function submitTicket(e: React.FormEvent) {
    e.preventDefault();
    setNotice('');
    setError('');
    setSendingTicket(true);
    try {
      await api.post('/api/support/tickets', { subject: subject.trim(), message: message.trim() });
      setSubject('');
      setMessage('');
      setNotice('تم فتح تذكرة الدعم بنجاح ✓');
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر فتح التذكرة');
    } finally {
      setSendingTicket(false);
    }
  }

  async function submitService(e: React.FormEvent) {
    e.preventDefault();
    setNotice('');
    setError('');
    setSendingService(true);
    try {
      await api.post('/api/services/requests', {
        serviceKey,
        notes: serviceNotes.trim()
      });
      setServiceNotes('');
      setNotice('تم إرسال طلب خدمة الخبراء بنجاح ✓');
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر إرسال الطلب');
    } finally {
      setSendingService(false);
    }
  }

  return (
    <AppShell
      title="خدمات الخبراء والدعم الفني"
      subtitle="افتح تذكرة دعم أو اطلب خدمة خبراء وتابع الردود"
      user={boot?.me}
      error={bootError}
      onRetry={() => void reloadBoot()}
    >
      {notice && <p role="status" className="mb-4 text-sm font-bold text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="mb-4 text-sm font-bold text-[var(--danger)]">{error}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="of-card p-6 space-y-4">
          <h2 className="font-extrabold text-base">تذاكر الدعم الفني</h2>
          <form onSubmit={submitTicket} className="space-y-3">
            <div>
              <label htmlFor="ticket-subject" className="text-xs font-bold block mb-1">موضوع التذكرة</label>
              <input id="ticket-subject" className="of-input" placeholder="مثال: استفسار حول مزامنة نون" value={subject} onChange={(e) => setSubject(e.target.value)} required />
            </div>
            <div>
              <label htmlFor="ticket-message" className="text-xs font-bold block mb-1">تفاصيل المشكلة</label>
              <textarea id="ticket-message" rows={3} className="of-input" placeholder="اشرح المشكلة بالتفصيل..." value={message} onChange={(e) => setMessage(e.target.value)} required />
            </div>
            <button type="submit" disabled={sendingTicket} className="rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white disabled:opacity-60">
              {sendingTicket ? 'جارٍ الإرسال...' : 'إرسال التذكرة'}
            </button>
          </form>
          <div className="space-y-2 pt-2">
            {tickets.length === 0 ? (
              <p className="text-xs text-[var(--muted)] text-center py-4">لا توجد تذاكر دعم مفتوحة حاليًا.</p>
            ) : (
              tickets.map((t) => (
                <div key={t.id} className="rounded-xl border border-[var(--border)] p-3 space-y-1 text-sm">
                  <div className="flex justify-between font-bold gap-2">
                    <span>{t.subject}</span>
                    <span className="text-xs text-[var(--muted)] shrink-0">{formatTicketStatusAr(t.status)} · {fmtDate(t.createdAt)}</span>
                  </div>
                  <p className="text-xs text-[var(--muted)]">{t.message}</p>
                  {t.reply && (
                    <div className="rounded-lg bg-emerald-50 dark:bg-emerald-950/30 p-2 text-xs font-semibold text-emerald-800 dark:text-emerald-200">
                      رد الإدارة: {t.reply}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </section>

        <section className="of-card p-6 space-y-4">
          <h2 className="font-extrabold text-base">طلبات خدمات الخبراء</h2>
          <form onSubmit={submitService} className="space-y-3">
            <div>
              <label htmlFor="service-select" className="text-xs font-bold block mb-1">اختر الخدمة</label>
              <select id="service-select" className="of-input" value={serviceKey} onChange={(e) => setServiceKey(e.target.value)} required>
                {serviceOptions.map((s) => (
                  <option key={s.key} value={s.key}>{s.title}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="service-notes" className="text-xs font-bold block mb-1">ملاحظات إضافية لفريق الخبراء</label>
              <textarea id="service-notes" rows={3} className="of-input" placeholder="اكتب أي تفاصيل تساعد الفريق..." value={serviceNotes} onChange={(e) => setServiceNotes(e.target.value)} />
            </div>
            <button type="submit" disabled={sendingService || !serviceKey} className="rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white disabled:opacity-60">
              {sendingService ? 'جارٍ الإرسال...' : 'طلب الخدمة'}
            </button>
          </form>
          <div className="space-y-2 pt-2">
            {requests.length === 0 ? (
              <p className="text-xs text-[var(--muted)] text-center py-4">لا توجد طلبات خدمات خبراء بعد.</p>
            ) : (
              requests.map((r) => (
                <div key={r.id} className="rounded-xl border border-[var(--border)] p-3 text-sm space-y-1">
                  <div className="flex justify-between font-bold gap-2">
                    <span>{r.serviceTitle || r.service_title}</span>
                    <span className="text-xs font-mono-num shrink-0" dir="ltr">{r.refCode || r.ref_code || `#${r.id}`}</span>
                  </div>
                  <div className="text-xs text-[var(--muted)]">الحالة: {formatTicketStatusAr(r.status)} · {fmtDate(r.createdAt || r.created_at)}</div>
                  {(r.adminNotes || r.admin_notes) && (
                    <div className="text-xs text-emerald-700 dark:text-emerald-300">ملاحظة الإدارة: {r.adminNotes || r.admin_notes}</div>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </AppShell>
  );
}
