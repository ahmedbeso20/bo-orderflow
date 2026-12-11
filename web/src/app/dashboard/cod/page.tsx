'use client';

import React, { useEffect, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { api, ApiError } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtDate, fmtEGP } from '@/lib/format';

interface CodCourier {
  key: string;
  label: string;
  cycle?: string;
  collected: number;
  pending: number;
  fees: number;
  net: number;
}

interface CodPayoutRow {
  id: number;
  courier: string;
  gross: number;
  fees: number;
  net: number;
  handle?: string;
  createdAt?: string;
  created_at?: string;
}

interface CodResponse {
  couriers?: CodCourier[];
  totals?: { collected: number; pending: number; fees: number; net: number };
  accountingNotice?: string;
}

export default function CodAndProfitPage() {
  const { data: boot, error: bootError, reload: reloadBoot } = useBootstrap();
  const [cod, setCod] = useState<CodResponse | null>(null);
  const [payouts, setPayouts] = useState<CodPayoutRow[]>([]);
  const [busyCourier, setBusyCourier] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [price, setPrice] = useState(1000);
  const [cost, setCost] = useState(550);
  const [shipping, setShipping] = useState(65);
  const [commissionPct, setCommissionPct] = useState(12);

  async function loadCod() {
    try {
      const [res, payRes] = await Promise.all([
        api.get<CodResponse>('/api/cod'),
        api.get<{ payouts?: CodPayoutRow[]; items?: CodPayoutRow[] }>('/api/cod/payouts').catch(() => ({ payouts: [] as CodPayoutRow[], items: [] as CodPayoutRow[] }))
      ]);
      setCod(res);
      setPayouts(payRes.payouts || payRes.items || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تحميل بيانات COD');
    }
  }

  useEffect(() => {
    if (boot?.me) void loadCod();
  }, [boot?.me]);

  async function requestPayout(key: string) {
    setNotice('');
    setError('');
    setBusyCourier(key);
    try {
      await api.post(`/api/cod/${encodeURIComponent(key)}/payout`, {});
      setNotice('تم تسجيل طلب تسوية الدفع عند الاستلام بنجاح ✓');
      await loadCod();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تسجيل التسوية');
    } finally {
      setBusyCourier('');
    }
  }

  const commission = (price * commissionPct) / 100;
  const netProfit = price - cost - shipping - commission;
  const margin = price > 0 ? Math.round((netProfit / price) * 100) : 0;

  return (
    <AppShell
      title="تحصيلات COD وحاسبة الأرباح"
      subtitle="متابعة شركات الشحن وحساب صافي الربح بالجنيه المصري"
      user={boot?.me}
      error={bootError}
      onRetry={() => void reloadBoot()}
    >
      {cod?.accountingNotice && (
        <div className="mb-5 rounded-xl border border-amber-500/30 bg-amber-50 dark:bg-amber-950/30 p-3.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
          {cod.accountingNotice}
        </div>
      )}
      {notice && <p role="status" className="mb-4 text-sm font-bold text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="mb-4 text-sm font-bold text-[var(--danger)]">{error}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
        <section className="of-card p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-extrabold text-base">تسويات الدفع عند الاستلام (COD)</h2>
            {cod?.totals && (
              <span className="text-xs font-mono-num font-bold text-emerald-600">
                صافي جاهز: {fmtEGP(cod.totals.net)}
              </span>
            )}
          </div>
          <div className="space-y-3">
            {(cod?.couriers || []).map((c) => (
              <div key={c.key} className="rounded-xl border border-[var(--border)] p-4 flex items-center justify-between gap-3">
                <div>
                  <div className="font-bold">{c.label}</div>
                  <div className="text-xs text-[var(--muted)]">
                    محصّل: {fmtEGP(c.collected)} · رسوم: {fmtEGP(c.fees)} · معلّق: {fmtEGP(c.pending)}
                  </div>
                  {c.cycle && <div className="text-[11px] text-[var(--muted)]">دورة التحويل: {c.cycle}</div>}
                </div>
                <div className="text-left space-y-1">
                  <div className="font-mono-num font-bold text-emerald-600">{fmtEGP(c.net)}</div>
                  {c.net > 0 && (
                    <button
                      type="button"
                      disabled={busyCourier === c.key}
                      onClick={() => void requestPayout(c.key)}
                      className="rounded-lg bg-[#0C5CA4] px-3 py-1 text-xs font-bold text-white disabled:opacity-60"
                    >
                      {busyCourier === c.key ? 'جارٍ التسجيل...' : 'تسجيل تسوية'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="of-card p-6 space-y-4">
          <h2 className="font-extrabold text-base">حاسبة أرباح المنصات المصرية</h2>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="calc-price" className="text-xs font-bold block mb-1">سعر البيع (ج.م)</label>
              <input id="calc-price" type="number" className="of-input" value={price} onChange={(e) => setPrice(Number(e.target.value))} />
            </div>
            <div>
              <label htmlFor="calc-cost" className="text-xs font-bold block mb-1">تكلفة المنتج (ج.م)</label>
              <input id="calc-cost" type="number" className="of-input" value={cost} onChange={(e) => setCost(Number(e.target.value))} />
            </div>
            <div>
              <label htmlFor="calc-shipping" className="text-xs font-bold block mb-1">الشحن والتغليف (ج.م)</label>
              <input id="calc-shipping" type="number" className="of-input" value={shipping} onChange={(e) => setShipping(Number(e.target.value))} />
            </div>
            <div>
              <label htmlFor="calc-commission" className="text-xs font-bold block mb-1">عمولة المنصة (%)</label>
              <input id="calc-commission" type="number" className="of-input" value={commissionPct} onChange={(e) => setCommissionPct(Number(e.target.value))} />
            </div>
          </div>

          <div className="rounded-xl bg-[var(--surface-alt)] p-4 grid grid-cols-3 gap-3 text-center">
            <div>
              <div className="text-xs text-[var(--muted)]">العمولة</div>
              <div className="font-mono-num font-bold">{fmtEGP(commission)}</div>
            </div>
            <div>
              <div className="text-xs text-[var(--muted)]">صافي الربح</div>
              <div className={`font-mono-num font-extrabold ${netProfit >= 0 ? 'text-emerald-600' : 'text-[var(--danger)]'}`}>
                {fmtEGP(netProfit)}
              </div>
            </div>
            <div>
              <div className="text-xs text-[var(--muted)]">الهامش</div>
              <div className="font-mono-num font-bold">{margin}%</div>
            </div>
          </div>
        </section>
      </div>

      <section className="of-card overflow-x-auto">
        <div className="p-4 border-b border-[var(--border)] font-extrabold text-sm">سجل التسويات المسجّلة</div>
        <table className="w-full text-sm text-right">
          <thead className="bg-[var(--surface-alt)] text-xs">
            <tr>
              <th className="p-3">شركة الشحن</th>
              <th className="p-3">الإجمالي المحصّل</th>
              <th className="p-3">الرسوم</th>
              <th className="p-3">الصافي</th>
              <th className="p-3">حساب الاستلام (InstaPay)</th>
              <th className="p-3">التاريخ</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border)]">
            {payouts.length === 0 ? (
              <tr>
                <td colSpan={6} className="p-6 text-center text-xs text-[var(--muted)]">
                  لا توجد تسويات COD مسجّلة حتى الآن.
                </td>
              </tr>
            ) : (
              payouts.map((p) => (
                <tr key={p.id}>
                  <td className="p-3 font-bold">{p.courier}</td>
                  <td className="p-3 font-mono-num">{fmtEGP(p.gross)}</td>
                  <td className="p-3 font-mono-num text-[var(--muted)]">{fmtEGP(p.fees)}</td>
                  <td className="p-3 font-mono-num font-bold text-emerald-600">{fmtEGP(p.net)}</td>
                  <td className="p-3 font-mono-num text-xs" dir="ltr">{p.handle || '—'}</td>
                  <td className="p-3 text-xs text-[var(--muted)]">{fmtDate(p.createdAt || p.created_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </AppShell>
  );
}
