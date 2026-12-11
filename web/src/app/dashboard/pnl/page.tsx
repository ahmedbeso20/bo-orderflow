'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/AppShell';
import { api, ApiError, getImpersonationToken } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtDate, fmtEGP, fmtNum, MARKET_NAMES, ORDER_STATUS_LABELS } from '@/lib/format';

type PeriodPreset =
  | 'today'
  | 'yesterday'
  | 'last7d'
  | 'thisMonth'
  | 'lastMonth'
  | 'last30d'
  | 'last90d'
  | 'custom';

type MarketFilter = 'all' | 'a' | 'n' | 'j' | 't' | 'k';
type MarketKey = 'a' | 'n' | 'j' | 't' | 'k';
type ExpenseCategory =
  | 'ads'
  | 'rent'
  | 'salaries'
  | 'packaging_bulk'
  | 'software'
  | 'photography'
  | 'other';
type ExpenseRecurrence = 'once' | 'monthly';

interface WindowPnl {
  label: string;
  from: string;
  to: string;
  orderCount: number;
  returnedCount: number;
  settledCount: number;
  settledOrdersPct: number;
  grossSales: number;
  refundsAndRtoValue: number;
  marketplaceCommissions: number;
  shippingAndFulfillmentFees: number;
  rtoShippingLoss: number;
  cogsFifo: number;
  packagingCost: number;
  adSpend: number;
  otherFees: number;
  vat: number;
  operatingExpenses: number;
  netProfit: number;
  netMarginPct: number;
  roiPct: number;
}

interface PnlProductRow {
  productId: number | null;
  sku: string;
  name: string;
  cat: string;
  costMissing: boolean;
  unitsSold: number;
  unitsReturned: number;
  revenue: number;
  fees: number;
  cogs: number;
  netProfit: number;
  returnRatePct: number;
  marginPct: number;
  roiPct: number;
  isLosing: boolean;
}

interface PnlOrderSummary {
  id: number;
  no: number;
  externalRef: string;
  market: string;
  status: number;
  total: number;
  feesSource: string;
  financialSettledAt: string | null;
  cogsFifo: number;
  feesTotal: number;
  packagingCost: number;
  netProfit: number;
  createdAt: string;
}

interface PnlReport {
  market: string;
  missingCogsCount: number;
  periods: {
    today: WindowPnl;
    yesterday: WindowPnl;
    last7d: WindowPnl;
    thisMonth: WindowPnl;
    lastMonth: WindowPnl;
  };
  selected: WindowPnl;
  products: PnlProductRow[];
  orders: PnlOrderSummary[];
  generatedAt: string;
}

interface ExpenseItem {
  id: number;
  title: string;
  category: ExpenseCategory;
  market: string;
  amount: number;
  recurrence: ExpenseRecurrence;
  expenseDate: string;
  notes: string;
  createdAt: string;
}

interface FeeRuleItem {
  id: number;
  market: MarketKey;
  cat: string;
  commissionPct: number;
  fulfillmentFee: number;
  closingFee: number;
  rtoShipMultiplier: number;
  updatedAt?: string;
}

interface SettlementImportResult {
  ok: boolean;
  matchedOrders: number;
  feeLinesInserted: number;
  unmatchedCount: number;
  unmatchedRefs: string[];
}

interface MarketPnlRow {
  market: MarketKey;
  window: WindowPnl;
}

const MARKET_KEYS: MarketKey[] = ['a', 'n', 'j', 't', 'k'];

const EXPENSE_CATEGORIES: Array<{ value: ExpenseCategory; label: string }> = [
  { value: 'ads', label: 'إعلانات ممولة' },
  { value: 'rent', label: 'إيجار ومخازن' },
  { value: 'salaries', label: 'رواتب وفريق عمل' },
  { value: 'packaging_bulk', label: 'تغليف بالجملة' },
  { value: 'software', label: 'برامج واشتراكات' },
  { value: 'photography', label: 'تصوير ومحتوى' },
  { value: 'other', label: 'أخرى' }
];

const EXPENSE_CATEGORY_LABELS: Record<string, string> = Object.fromEntries(
  EXPENSE_CATEGORIES.map((c) => [c.value, c.label])
);

const PERIOD_PRESETS: Array<{ key: Exclude<PeriodPreset, 'custom'>; label: string }> = [
  { key: 'today', label: 'اليوم' },
  { key: 'yesterday', label: 'أمس' },
  { key: 'last7d', label: 'آخر ٧ أيام' },
  { key: 'thisMonth', label: 'هذا الشهر' },
  { key: 'lastMonth', label: 'الشهر الماضي' },
  { key: 'last30d', label: 'آخر ٣٠ يومًا' },
  { key: 'last90d', label: 'آخر ٩٠ يومًا' }
];

const SUMMARY_PERIOD_KEYS: Array<'today' | 'yesterday' | 'last7d' | 'thisMonth' | 'lastMonth'> = [
  'today',
  'yesterday',
  'last7d',
  'thisMonth',
  'lastMonth'
];

const MARKET_HEADER_ALIASES = new Set(['market', 'platform', 'channel', 'السوق', 'المنصة']);
const MAX_CSV_UPLOAD_BYTES = 2 * 1024 * 1024;

function toUtcYmd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function getPresetRange(preset: Exclude<PeriodPreset, 'custom'>): { from: string; to: string } {
  const dayMs = 86_400_000;
  const now = new Date();
  const startToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const today = toUtcYmd(startToday);
  switch (preset) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const y = toUtcYmd(startToday - dayMs);
      return { from: y, to: y };
    }
    case 'last7d':
      return { from: toUtcYmd(startToday - 6 * dayMs), to: today };
    case 'last30d':
      return { from: toUtcYmd(startToday - 29 * dayMs), to: today };
    case 'last90d':
      return { from: toUtcYmd(startToday - 89 * dayMs), to: today };
    case 'lastMonth': {
      const firstLastMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
      const lastDayLastMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0);
      return { from: toUtcYmd(firstLastMonth), to: toUtcYmd(lastDayLastMonth) };
    }
    case 'thisMonth':
    default: {
      const firstThisMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      return { from: toUtcYmd(firstThisMonth), to: today };
    }
  }
}

function buildPnlQuery(from: string, to: string, market: MarketFilter): string {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (market && market !== 'all') params.set('market', market);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function parseCsvRows(input: string): string[][] {
  const src = input.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function applyDefaultMarketToCsv(rawCsv: string, defaultMarket: '' | MarketKey): string {
  if (!defaultMarket) return rawCsv.trim();
  const rows = parseCsvRows(rawCsv);
  if (rows.length < 2) return rawCsv.trim();

  const header = [...rows[0]];
  const marketColIdx = header.findIndex((cell) =>
    MARKET_HEADER_ALIASES.has(cell.trim().toLowerCase())
  );

  const normalizedRows = rows.slice(1).map((r) => {
    const next = [...r];
    if (marketColIdx === -1) {
      while (next.length < header.length) next.push('');
      next.push(defaultMarket);
    } else {
      while (next.length <= marketColIdx) next.push('');
      if (!next[marketColIdx].trim()) {
        next[marketColIdx] = defaultMarket;
      }
    }
    return next;
  });

  if (marketColIdx === -1) {
    header.push('market');
  }

  return [header, ...normalizedRows]
    .map((r) => r.map((c) => escapeCsvCell(c)).join(','))
    .join('\n');
}

function fmtPct(value: number | null | undefined): string {
  const n = Number(value || 0);
  return `${n.toLocaleString('ar-EG', { maximumFractionDigits: 1 })}%`;
}

export default function PnlDashboardPage() {
  const { data: boot } = useBootstrap();
  const initialRange = useMemo(() => getPresetRange('thisMonth'), []);

  const [preset, setPreset] = useState<PeriodPreset>('thisMonth');
  const [fromDate, setFromDate] = useState(initialRange.from);
  const [toDate, setToDate] = useState(initialRange.to);
  const [market, setMarket] = useState<MarketFilter>('all');

  const [report, setReport] = useState<PnlReport | null>(null);
  const [marketRows, setMarketRows] = useState<MarketPnlRow[]>([]);
  const [expenses, setExpenses] = useState<ExpenseItem[]>([]);
  const [feeRules, setFeeRules] = useState<FeeRuleItem[]>([]);

  const [loadingPnl, setLoadingPnl] = useState(false);
  const [loadingExtras, setLoadingExtras] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [syncingAmazon, setSyncingAmazon] = useState(false);

  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [productSearch, setProductSearch] = useState('');
  const [activeTab, setActiveTab] = useState<'overview' | 'expenses' | 'rules' | 'settlements'>('overview');

  // Settlement CSV import form
  const [settlementMarket, setSettlementMarket] = useState<'' | MarketKey>('');
  const [settlementCsv, setSettlementCsv] = useState('');
  const [settlementFileName, setSettlementFileName] = useState('');
  const [importingCsv, setImportingCsv] = useState(false);
  const [importResult, setImportResult] = useState<SettlementImportResult | null>(null);

  // Operating expense form
  const [expTitle, setExpTitle] = useState('');
  const [expCategory, setExpCategory] = useState<ExpenseCategory>('ads');
  const [expMarket, setExpMarket] = useState<MarketFilter>('all');
  const [expAmount, setExpAmount] = useState('');
  const [expRecurrence, setExpRecurrence] = useState<ExpenseRecurrence>('once');
  const [expDate, setExpDate] = useState(initialRange.to);
  const [expNotes, setExpNotes] = useState('');
  const [savingExpense, setSavingExpense] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deletingExpenseId, setDeletingExpenseId] = useState<number | null>(null);

  // Fee rule form
  const [ruleMarket, setRuleMarket] = useState<MarketKey>('a');
  const [ruleCat, setRuleCat] = useState('all');
  const [ruleCommissionPct, setRuleCommissionPct] = useState('12');
  const [ruleFulfillmentFee, setRuleFulfillmentFee] = useState('0');
  const [ruleClosingFee, setRuleClosingFee] = useState('0');
  const [ruleRtoMultiplier, setRuleRtoMultiplier] = useState('1.8');
  const [savingRule, setSavingRule] = useState(false);

  const isReadOnly = Boolean(boot?.me?.readOnly || boot?.me?.impersonatedBy);

  const loadPnl = useCallback(async () => {
    if (fromDate && toDate && fromDate > toDate) {
      setError('تاريخ البداية يجب أن يكون قبل أو مساويًا لتاريخ النهاية.');
      return;
    }
    setLoadingPnl(true);
    setError('');
    try {
      const mainQs = buildPnlQuery(fromDate, toDate, market);
      const targetMarkets: MarketKey[] = market === 'all' ? MARKET_KEYS : [market];

      const [mainReport, perMarketSettled] = await Promise.all([
        api.get<PnlReport>(`/api/finance/pnl${mainQs}`),
        Promise.allSettled(
          targetMarkets.map(async (mk) => {
            const r = await api.get<PnlReport>(`/api/finance/pnl${buildPnlQuery(fromDate, toDate, mk)}`);
            return { market: mk, window: r.selected };
          })
        )
      ]);

      setReport(mainReport);
      const nextRows: MarketPnlRow[] = [];
      for (const item of perMarketSettled) {
        if (item.status === 'fulfilled' && item.value.window) {
          nextRows.push(item.value);
        }
      }
      setMarketRows(nextRows);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر تحميل تقرير الأرباح والخسائر.');
    } finally {
      setLoadingPnl(false);
    }
  }, [fromDate, toDate, market]);

  const loadExtras = useCallback(async () => {
    setLoadingExtras(true);
    try {
      const [expRes, rulesRes] = await Promise.all([
        api.get<{ expenses?: ExpenseItem[] }>('/api/finance/expenses'),
        api.get<{ rules?: FeeRuleItem[] }>('/api/finance/fee-rules')
      ]);
      setExpenses(expRes.expenses || []);
      setFeeRules(rulesRes.rules || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر تحميل المصاريف وقواعد العمولات.');
    } finally {
      setLoadingExtras(false);
    }
  }, []);

  useEffect(() => {
    if (boot?.me) {
      void loadPnl();
    }
  }, [boot?.me, loadPnl]);

  useEffect(() => {
    if (boot?.me) {
      void loadExtras();
    }
  }, [boot?.me, loadExtras]);

  function selectPreset(next: Exclude<PeriodPreset, 'custom'>) {
    const range = getPresetRange(next);
    setPreset(next);
    setFromDate(range.from);
    setToDate(range.to);
  }

  async function handleExportCsv() {
    setExportingCsv(true);
    setError('');
    setNotice('');
    try {
      const qs = buildPnlQuery(fromDate, toDate, market);
      const headers: Record<string, string> = {
        'X-Requested-With': 'omniarab'
      };
      const impToken = getImpersonationToken();
      if (impToken) {
        headers['X-Impersonate-Token'] = impToken;
      }

      const res = await fetch(`/api/finance/pnl/export.csv${qs}`, {
        method: 'GET',
        credentials: 'include',
        headers,
        cache: 'no-store'
      });

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || 'تعذّر تصدير ملف CSV.');
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `orderflow-pnl-${fromDate || 'report'}-${toDate || 'now'}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setNotice('تم تنزيل تقرير الأرباح والخسائر بصيغة CSV بنجاح.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذّر تصدير ملف CSV.');
    } finally {
      setExportingCsv(false);
    }
  }

  async function handleSyncAmazonFinances() {
    setSyncingAmazon(true);
    setError('');
    setNotice('');
    try {
      const payload = fromDate ? { sinceIso: `${fromDate}T00:00:00.000Z` } : {};
      const res = await api.post<{ message?: string; matchedOrders?: number; feeLinesInserted?: number }>(
        '/api/integrations/connections/a/sync-finances',
        payload
      );
      setNotice(
        res.message ||
          `تمت مزامنة التسويات المالية من أمازون (${fmtNum(res.matchedOrders)} طلبًا و${fmtNum(res.feeLinesInserted)} بند رسوم).`
      );
      await loadPnl();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setError(err.message || 'مزامنة التسويات المالية غير متاحة لهذا الحساب (الحساب التجريبي أو وضع القراءة فقط).');
      } else {
        setError(err instanceof ApiError ? err.message : 'تعذّر سحب التسويات المالية من أمازون.');
      }
    } finally {
      setSyncingAmazon(false);
    }
  }

  async function handleSettlementFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    setError('');
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_CSV_UPLOAD_BYTES) {
      setError('حجم ملف CSV يتجاوز الحد الأقصى المسموح (٢ ميجابايت).');
      e.target.value = '';
      return;
    }
    const lowerName = file.name.toLowerCase();
    const validType =
      file.type === 'text/csv' ||
      file.type === 'text/plain' ||
      file.type === 'application/vnd.ms-excel' ||
      lowerName.endsWith('.csv') ||
      lowerName.endsWith('.txt');
    if (!validType) {
      setError('يرجى اختيار ملف تسوية بصيغة CSV فقط.');
      e.target.value = '';
      return;
    }
    try {
      const content = await file.text();
      setSettlementCsv(content);
      setSettlementFileName(file.name);
      setImportResult(null);
    } catch {
      setError('تعذّر قراءة ملف CSV المحدد.');
    }
  }

  async function handleImportSettlement(e: React.FormEvent) {
    e.preventDefault();
    if (!settlementCsv.trim()) {
      setError('ألصق محتوى ملف التسوية CSV أو ارفع ملفًا أولًا.');
      return;
    }
    setImportingCsv(true);
    setError('');
    setNotice('');
    setImportResult(null);
    try {
      const preparedCsv = applyDefaultMarketToCsv(settlementCsv, settlementMarket);
      const res = await api.post<SettlementImportResult>('/api/finance/settlements/import', {
        csv: preparedCsv
      });
      setImportResult(res);
      setNotice(
        `تم استيراد التسوية: طوبِق ${fmtNum(res.matchedOrders)} طلبًا وأُدرج ${fmtNum(res.feeLinesInserted)} بند رسوم فعلي.`
      );
      await loadPnl();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر استيراد ملف التسوية CSV.');
    } finally {
      setImportingCsv(false);
    }
  }

  async function handleAddExpense(e: React.FormEvent) {
    e.preventDefault();
    const numericAmount = Number(expAmount);
    if (expTitle.trim().length < 2) {
      setError('أدخل عنوانًا واضحًا للمصروف (حرفان على الأقل).');
      return;
    }
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      setError('أدخل مبلغًا صحيحًا أكبر من صفر.');
      return;
    }
    setSavingExpense(true);
    setError('');
    setNotice('');
    try {
      await api.post('/api/finance/expenses', {
        title: expTitle.trim(),
        category: expCategory,
        market: expMarket,
        amount: numericAmount,
        recurrence: expRecurrence,
        expenseDate: expDate,
        notes: expNotes.trim()
      });
      setExpTitle('');
      setExpAmount('');
      setExpNotes('');
      setNotice('تم تسجيل المصروف التشغيلي وتحديث حساب الأرباح بنجاح.');
      await Promise.all([loadExtras(), loadPnl()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر إضافة المصروف التشغيلي.');
    } finally {
      setSavingExpense(false);
    }
  }

  async function handleDeleteExpense(id: number) {
    setDeletingExpenseId(id);
    setError('');
    setNotice('');
    try {
      await api.del(`/api/finance/expenses/${id}`);
      setConfirmDeleteId(null);
      setNotice('تم حذف المصروف التشغيلي وتحديث التقرير.');
      await Promise.all([loadExtras(), loadPnl()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر حذف المصروف.');
    } finally {
      setDeletingExpenseId(null);
    }
  }

  async function handleSaveFeeRule(e: React.FormEvent) {
    e.preventDefault();
    const commissionPct = Number(ruleCommissionPct);
    const fulfillmentFee = Number(ruleFulfillmentFee || 0);
    const closingFee = Number(ruleClosingFee || 0);
    const rtoShipMultiplier = Number(ruleRtoMultiplier || 1.8);

    if (!Number.isFinite(commissionPct) || commissionPct < 0 || commissionPct > 60) {
      setError('نسبة العمولة يجب أن تكون بين ٠٪ و٦٠٪.');
      return;
    }
    if (!Number.isFinite(fulfillmentFee) || fulfillmentFee < 0 || fulfillmentFee > 10000) {
      setError('رسوم التجهيز يجب أن تكون بين ٠ و١٠٬٠٠٠ ج.م.');
      return;
    }
    if (!Number.isFinite(closingFee) || closingFee < 0 || closingFee > 10000) {
      setError('رسوم الإغلاق يجب أن تكون بين ٠ و١٠٬٠٠٠ ج.م.');
      return;
    }
    if (!Number.isFinite(rtoShipMultiplier) || rtoShipMultiplier < 0 || rtoShipMultiplier > 5) {
      setError('معامل شحن المرتجع RTO يجب أن يكون بين ٠ و٥.');
      return;
    }

    setSavingRule(true);
    setError('');
    setNotice('');
    try {
      const res = await api.put<{ ok: boolean; rules?: FeeRuleItem[] }>('/api/finance/fee-rules', {
        market: ruleMarket,
        cat: ruleCat.trim() || 'all',
        commissionPct,
        fulfillmentFee,
        closingFee,
        rtoShipMultiplier
      });
      if (res.rules) setFeeRules(res.rules);
      setNotice(`تم حفظ قاعدة العمولات لمنصة ${MARKET_NAMES[ruleMarket] || ruleMarket} بنجاح.`);
      await loadPnl();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذّر حفظ قاعدة الرسوم.');
    } finally {
      setSavingRule(false);
    }
  }

  function populateRuleForEdit(rule: FeeRuleItem) {
    setRuleMarket(rule.market);
    setRuleCat(rule.cat || 'all');
    setRuleCommissionPct(String(rule.commissionPct));
    setRuleFulfillmentFee(String(rule.fulfillmentFee));
    setRuleClosingFee(String(rule.closingFee));
    setRuleRtoMultiplier(String(rule.rtoShipMultiplier));
    setActiveTab('rules');
  }

  const selected = report?.selected;
  const totalMarketplaceFees =
    (selected?.marketplaceCommissions || 0) + (selected?.vat || 0) + (selected?.otherFees || 0);
  const totalShippingAndRto =
    (selected?.shippingAndFulfillmentFees || 0) + (selected?.rtoShippingLoss || 0);

  const filteredProducts = useMemo(() => {
    const list = report?.products || [];
    const q = productSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.cat.toLowerCase().includes(q)
    );
  }, [report?.products, productSearch]);

  return (
    <AppShell
      title="الأرباح والخسائر الحقيقية (P&L)"
      subtitle="قائمة دخل دقيقة بنظام FIFO مع عمولات المنصات، خسائر RTO، التسويات المالية، والمصاريف التشغيلية"
      user={boot?.me}
    >
      {report && report.missingCogsCount > 0 && (
        <div
          role="status"
          className="mb-5 rounded-xl border border-amber-500/30 bg-amber-50 dark:bg-amber-950/30 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200"
        >
          <span>
            يوجد {fmtNum(report.missingCogsCount)} منتج بتكلفة شراء مفقودة أو تقديرية — أضف التكاليف الفعلية لحساب صافي ربح أدق.
          </span>
          <Link href="/dashboard/products" className="font-extrabold underline hover:opacity-80">
            تحديث تكاليف المنتجات
          </Link>
        </div>
      )}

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

      {/* Period & Market Filters + Top Actions */}
      <section className="of-card p-5 mb-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="الفترات الزمنية السريعة">
            {PERIOD_PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                disabled={loadingPnl}
                onClick={() => selectPreset(p.key)}
                className={`rounded-xl px-3 py-1.5 text-xs font-bold transition-colors disabled:opacity-60 cursor-pointer ${
                  preset === p.key
                    ? 'bg-[#0C5CA4] text-white'
                    : 'border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)]'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={syncingAmazon || isReadOnly}
              onClick={() => void handleSyncAmazonFinances()}
              className="rounded-xl border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-bold disabled:opacity-50 cursor-pointer"
            >
              {syncingAmazon ? 'جارٍ سحب تسويات أمازون…' : '🔄 مزامنة مالية أمازون'}
            </button>
            <button
              type="button"
              disabled={exportingCsv || loadingPnl}
              onClick={() => void handleExportCsv()}
              className="rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] px-3.5 py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
            >
              {exportingCsv ? 'جارٍ التصدير…' : '📥 تصدير CSV'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-4 gap-3 items-end">
          <div>
            <label htmlFor="pnl-from" className="text-xs font-bold block mb-1">
              من تاريخ
            </label>
            <input
              id="pnl-from"
              type="date"
              className="of-input text-xs"
              value={fromDate}
              onChange={(e) => {
                setPreset('custom');
                setFromDate(e.target.value);
              }}
            />
          </div>
          <div>
            <label htmlFor="pnl-to" className="text-xs font-bold block mb-1">
              إلى تاريخ
            </label>
            <input
              id="pnl-to"
              type="date"
              className="of-input text-xs"
              value={toDate}
              onChange={(e) => {
                setPreset('custom');
                setToDate(e.target.value);
              }}
            />
          </div>
          <div>
            <label htmlFor="pnl-market" className="text-xs font-bold block mb-1">
              السوق / المنصة
            </label>
            <select
              id="pnl-market"
              className="of-input text-xs"
              value={market}
              onChange={(e) => setMarket(e.target.value as MarketFilter)}
            >
              <option value="all">جميع الأسواق</option>
              {MARKET_KEYS.map((k) => (
                <option key={k} value={k}>
                  {MARKET_NAMES[k] || k}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            disabled={loadingPnl}
            onClick={() => void loadPnl()}
            className="rounded-xl border border-[var(--border)] bg-[var(--surface-alt)] hover:opacity-90 px-4 py-2.5 text-xs font-bold disabled:opacity-50 cursor-pointer"
          >
            {loadingPnl ? 'جارٍ التحديث…' : 'تحديث التقرير'}
          </button>
        </div>
      </section>

      {/* Multi-period comparison strip */}
      {report?.periods && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 mb-6">
          {SUMMARY_PERIOD_KEYS.map((key) => {
            const w = report.periods[key];
            const isSelected = preset === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => selectPreset(key)}
                className={`of-card p-3.5 text-right space-y-1 transition-colors cursor-pointer ${
                  isSelected ? 'ring-2 ring-[#0C5CA4]' : 'hover:bg-[var(--surface-alt)]/50'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] font-bold text-[var(--muted)]">
                  <span>{w.label}</span>
                  <span className="font-mono-num">{fmtNum(w.orderCount)} طلب</span>
                </div>
                <div
                  className={`text-base font-extrabold font-mono-num ${
                    w.netProfit >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-[var(--danger)]'
                  }`}
                >
                  {fmtEGP(w.netProfit)}
                </div>
                <div className="text-[11px] text-[var(--muted)] font-mono-num">
                  مبيعات: {fmtEGP(w.grossSales)} · {fmtPct(w.netMarginPct)}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Main KPI Cards */}
      <section aria-label="مؤشرات الأرباح الرئيسية" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">إجمالي المبيعات</div>
          <div className="text-2xl font-extrabold font-mono-num">
            {loadingPnl && !selected ? '…' : fmtEGP(selected?.grossSales)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            {fmtNum(selected?.orderCount)} طلب · مرتجعات بقيمة {fmtEGP(selected?.refundsAndRtoValue)}
          </div>
        </div>

        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">صافي الربح الحقيقي</div>
          <div
            className={`text-2xl font-extrabold font-mono-num ${
              (selected?.netProfit || 0) >= 0
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-[var(--danger)]'
            }`}
          >
            {loadingPnl && !selected ? '…' : fmtEGP(selected?.netProfit)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            العائد على الاستثمار ROI:{' '}
            <span className="font-mono-num font-bold">{fmtPct(selected?.roiPct)}</span>
          </div>
        </div>

        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">هامش صافي الربح</div>
          <div
            className={`text-2xl font-extrabold font-mono-num ${
              (selected?.netMarginPct || 0) >= 15
                ? 'text-emerald-600 dark:text-emerald-400'
                : (selected?.netMarginPct || 0) >= 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-[var(--danger)]'
            }`}
          >
            {loadingPnl && !selected ? '…' : fmtPct(selected?.netMarginPct)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            طلبات مسوّاة فعليًا: <span className="font-mono-num">{fmtPct(selected?.settledOrdersPct)}</span> (
            {fmtNum(selected?.settledCount)}/{fmtNum(selected?.orderCount)})
          </div>
        </div>

        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">تكلفة البضاعة (FIFO COGS)</div>
          <div className="text-2xl font-extrabold font-mono-num">
            {loadingPnl && !selected ? '…' : fmtEGP(selected?.cogsFifo)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            التغليف: <span className="font-mono-num">{fmtEGP(selected?.packagingCost)}</span>
          </div>
        </div>

        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">عمولات ورسوم المنصات</div>
          <div className="text-2xl font-extrabold font-mono-num text-amber-600 dark:text-amber-400">
            {loadingPnl && !selected ? '…' : fmtEGP(totalMarketplaceFees)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            عمولة {fmtEGP(selected?.marketplaceCommissions)} · ضريبة {fmtEGP(selected?.vat)}
            {(selected?.otherFees || 0) > 0 ? ` · أخرى ${fmtEGP(selected?.otherFees)}` : ''}
          </div>
        </div>

        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">الشحن وخسائر المرتجعات (RTO)</div>
          <div className="text-2xl font-extrabold font-mono-num text-rose-600 dark:text-rose-400">
            {loadingPnl && !selected ? '…' : fmtEGP(totalShippingAndRto)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            شحن وتجهيز {fmtEGP(selected?.shippingAndFulfillmentFees)} · RTO {fmtEGP(selected?.rtoShippingLoss)} (
            {fmtNum(selected?.returnedCount)} مرتجع)
          </div>
        </div>

        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">المصاريف التشغيلية</div>
          <div className="text-2xl font-extrabold font-mono-num">
            {loadingPnl && !selected ? '…' : fmtEGP(selected?.operatingExpenses)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            موزّعة تناسبيًا للمصاريف الشهرية
          </div>
        </div>

        <div className="of-card p-5 space-y-1">
          <div className="text-xs font-bold text-[var(--muted)]">إنفاق الإعلانات</div>
          <div className="text-2xl font-extrabold font-mono-num">
            {loadingPnl && !selected ? '…' : fmtEGP(selected?.adSpend)}
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            شامل إعلانات الطلبات ومصاريف الإعلانات
          </div>
        </div>
      </section>

      {/* Section Tabs */}
      <div className="flex flex-wrap gap-2 mb-6" role="tablist" aria-label="أقسام الربحية">
        {[
          { id: 'overview', label: '📊 الجداول والتحليل' },
          { id: 'expenses', label: `💸 المصاريف التشغيلية (${fmtNum(expenses.length)})` },
          { id: 'rules', label: `⚖️ قواعد عمولات المنصات (${fmtNum(feeRules.length)})` },
          { id: 'settlements', label: '📄 استيراد تسوية CSV' }
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={activeTab === t.id}
            onClick={() => setActiveTab(t.id as typeof activeTab)}
            className={`rounded-xl px-4 py-2 text-xs font-bold transition-colors cursor-pointer ${
              activeTab === t.id
                ? 'bg-[#0C5CA4] text-white'
                : 'border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* Per-Market Profitability Table */}
          <section className="of-card overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-extrabold text-sm">الربحية حسب المنصة</h2>
              <span className="text-xs text-[var(--muted)]">
                {selected?.label || 'الفترة المحددة'}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-right">
                <thead className="border-b border-[var(--border)] bg-[var(--surface-alt)] text-xs">
                  <tr>
                    <th className="p-3">المنصة</th>
                    <th className="p-3">الطلبات</th>
                    <th className="p-3">إجمالي المبيعات</th>
                    <th className="p-3">تكلفة FIFO</th>
                    <th className="p-3">العمولات والضريبة</th>
                    <th className="p-3">الشحن وRTO</th>
                    <th className="p-3">التشغيل والإعلانات</th>
                    <th className="p-3">صافي الربح</th>
                    <th className="p-3">الهامش</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {marketRows.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="p-6 text-center text-xs text-[var(--muted)]">
                        {loadingPnl ? 'جارٍ تحميل بيانات المنصات…' : 'لا توجد بيانات مالية للمنصات في هذه الفترة.'}
                      </td>
                    </tr>
                  ) : (
                    marketRows.map(({ market: mk, window: w }) => (
                      <tr key={mk} className="hover:bg-[var(--surface-alt)]/40">
                        <td className="p-3 font-bold">{MARKET_NAMES[mk] || mk}</td>
                        <td className="p-3 font-mono-num text-xs">
                          {fmtNum(w.orderCount)}
                          {w.returnedCount > 0 && (
                            <span className="block text-[11px] text-rose-600 dark:text-rose-400">
                              {fmtNum(w.returnedCount)} مرتجع
                            </span>
                          )}
                        </td>
                        <td className="p-3 font-mono-num font-semibold">{fmtEGP(w.grossSales)}</td>
                        <td className="p-3 font-mono-num text-xs">{fmtEGP(w.cogsFifo)}</td>
                        <td className="p-3 font-mono-num text-xs">
                          {fmtEGP(w.marketplaceCommissions + w.vat + w.otherFees)}
                        </td>
                        <td className="p-3 font-mono-num text-xs">
                          {fmtEGP(w.shippingAndFulfillmentFees + w.rtoShippingLoss)}
                        </td>
                        <td className="p-3 font-mono-num text-xs">
                          {fmtEGP(w.operatingExpenses + w.adSpend)}
                        </td>
                        <td
                          className={`p-3 font-mono-num font-extrabold ${
                            w.netProfit >= 0
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-[var(--danger)]'
                          }`}
                        >
                          {fmtEGP(w.netProfit)}
                        </td>
                        <td className="p-3 font-mono-num text-xs font-bold">{fmtPct(w.netMarginPct)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Per-Product Profitability Table */}
          <section className="of-card overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-extrabold text-sm">
                ربحية المنتجات ({fmtNum(filteredProducts.length)})
              </h2>
              <div className="w-full sm:w-64">
                <label htmlFor="pnl-product-search" className="sr-only">
                  البحث في المنتجات
                </label>
                <input
                  id="pnl-product-search"
                  type="search"
                  className="of-input text-xs py-1.5"
                  placeholder="ابحث بالاسم أو SKU أو الفئة..."
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-right">
                <thead className="border-b border-[var(--border)] bg-[var(--surface-alt)] text-xs">
                  <tr>
                    <th className="p-3">المنتج</th>
                    <th className="p-3">مباع / مرتجع</th>
                    <th className="p-3">الإيرادات</th>
                    <th className="p-3">الرسوم والشحن</th>
                    <th className="p-3">تكلفة FIFO</th>
                    <th className="p-3">صافي الربح</th>
                    <th className="p-3">الهامش / ROI</th>
                    <th className="p-3">الحالة</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {filteredProducts.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-xs text-[var(--muted)]">
                        {loadingPnl
                          ? 'جارٍ حساب ربحية المنتجات…'
                          : 'لا توجد مبيعات منتجات مطابقة للفلتر الحالي.'}
                      </td>
                    </tr>
                  ) : (
                    filteredProducts.map((pr, idx) => (
                      <tr key={`${pr.productId ?? pr.sku}-${idx}`} className="hover:bg-[var(--surface-alt)]/40">
                        <td className="p-3">
                          <div className="font-bold">{pr.name}</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            <span className="font-mono-num" dir="ltr">
                              {pr.sku}
                            </span>{' '}
                            · {pr.cat}
                          </div>
                        </td>
                        <td className="p-3 font-mono-num text-xs">
                          <div>{fmtNum(pr.unitsSold)} مباع</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            {fmtNum(pr.unitsReturned)} مرتجع ({fmtPct(pr.returnRatePct)})
                          </div>
                        </td>
                        <td className="p-3 font-mono-num font-semibold">{fmtEGP(pr.revenue)}</td>
                        <td className="p-3 font-mono-num text-xs">{fmtEGP(pr.fees)}</td>
                        <td className="p-3 font-mono-num text-xs">{fmtEGP(pr.cogs)}</td>
                        <td
                          className={`p-3 font-mono-num font-extrabold ${
                            pr.netProfit >= 0
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-[var(--danger)]'
                          }`}
                        >
                          {fmtEGP(pr.netProfit)}
                        </td>
                        <td className="p-3 font-mono-num text-xs">
                          <div className="font-bold">{fmtPct(pr.marginPct)}</div>
                          <div className="text-[11px] text-[var(--muted)]">ROI {fmtPct(pr.roiPct)}</div>
                        </td>
                        <td className="p-3">
                          {pr.isLosing ? (
                            <span className="inline-block rounded-full bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200 px-2.5 py-0.5 text-[11px] font-bold">
                              خاسر
                            </span>
                          ) : pr.costMissing ? (
                            <span className="inline-block rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200 px-2.5 py-0.5 text-[11px] font-bold">
                              تكلفة غير مؤكدة
                            </span>
                          ) : (
                            <span className="inline-block rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200 px-2.5 py-0.5 text-[11px] font-bold">
                              رابح
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Recent Order Financial Summaries */}
          <section className="of-card overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-extrabold text-sm">أحدث ملخصات أرباح الطلبات</h2>
              <span className="text-xs text-[var(--muted)]">حتى ٤٠ طلبًا ضمن الفترة المحددة</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-right">
                <thead className="border-b border-[var(--border)] bg-[var(--surface-alt)] text-xs">
                  <tr>
                    <th className="p-3">الطلب</th>
                    <th className="p-3">المنصة</th>
                    <th className="p-3">الحالة</th>
                    <th className="p-3">مصدر الرسوم</th>
                    <th className="p-3">الإجمالي</th>
                    <th className="p-3">FIFO</th>
                    <th className="p-3">إجمالي الرسوم</th>
                    <th className="p-3">الصافي</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {(report?.orders || []).length === 0 ? (
                    <tr>
                      <td colSpan={8} className="p-6 text-center text-xs text-[var(--muted)]">
                        لا توجد طلبات مسجّلة خلال هذه الفترة.
                      </td>
                    </tr>
                  ) : (
                    (report?.orders || []).map((o) => {
                      const st = ORDER_STATUS_LABELS[o.status] || {
                        label: String(o.status),
                        tone: 'bg-slate-200 text-slate-700'
                      };
                      const settled = o.feesSource !== 'estimated';
                      return (
                        <tr key={o.id}>
                          <td className="p-3 font-mono-num font-bold text-xs">
                            #{o.no}
                            {o.externalRef && (
                              <div className="text-[10px] font-normal text-[var(--muted)]" dir="ltr">
                                {o.externalRef}
                              </div>
                            )}
                            <div className="text-[10px] font-normal text-[var(--muted)]">
                              {fmtDate(o.createdAt)}
                            </div>
                          </td>
                          <td className="p-3 text-xs">{MARKET_NAMES[o.market] || o.market}</td>
                          <td className="p-3">
                            <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${st.tone}`}>
                              {st.label}
                            </span>
                          </td>
                          <td className="p-3">
                            <span
                              className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${
                                settled
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                                  : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                              }`}
                            >
                              {settled ? 'فعلي مسوّى' : 'تقديري'}
                            </span>
                          </td>
                          <td className="p-3 font-mono-num text-xs font-semibold">{fmtEGP(o.total)}</td>
                          <td className="p-3 font-mono-num text-xs">{fmtEGP(o.cogsFifo)}</td>
                          <td className="p-3 font-mono-num text-xs">{fmtEGP(o.feesTotal + o.packagingCost)}</td>
                          <td
                            className={`p-3 font-mono-num text-xs font-extrabold ${
                              o.netProfit >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-[var(--danger)]'
                            }`}
                          >
                            {fmtEGP(o.netProfit)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {activeTab === 'expenses' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <section className="of-card p-5 space-y-4">
            <h2 className="font-extrabold text-sm">إضافة مصروف تشغيلي</h2>
            <form onSubmit={(e) => void handleAddExpense(e)} className="space-y-3">
              <div>
                <label htmlFor="exp-title" className="text-xs font-bold block mb-1">
                  عنوان المصروف
                </label>
                <input
                  id="exp-title"
                  className="of-input text-xs"
                  required
                  minLength={2}
                  maxLength={120}
                  placeholder="مثال: حملة إعلانات ميتا / إيجار المخزن"
                  value={expTitle}
                  onChange={(e) => setExpTitle(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="exp-category" className="text-xs font-bold block mb-1">
                    التصنيف
                  </label>
                  <select
                    id="exp-category"
                    className="of-input text-xs"
                    value={expCategory}
                    onChange={(e) => setExpCategory(e.target.value as ExpenseCategory)}
                  >
                    {EXPENSE_CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="exp-market" className="text-xs font-bold block mb-1">
                    السوق
                  </label>
                  <select
                    id="exp-market"
                    className="of-input text-xs"
                    value={expMarket}
                    onChange={(e) => setExpMarket(e.target.value as MarketFilter)}
                  >
                    <option value="all">كل الأسواق</option>
                    {MARKET_KEYS.map((k) => (
                      <option key={k} value={k}>
                        {MARKET_NAMES[k] || k}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="exp-amount" className="text-xs font-bold block mb-1">
                    المبلغ (ج.م)
                  </label>
                  <input
                    id="exp-amount"
                    type="number"
                    min="0.01"
                    step="0.01"
                    required
                    className="of-input text-xs font-mono-num"
                    placeholder="0.00"
                    value={expAmount}
                    onChange={(e) => setExpAmount(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="exp-recurrence" className="text-xs font-bold block mb-1">
                    التكرار
                  </label>
                  <select
                    id="exp-recurrence"
                    className="of-input text-xs"
                    value={expRecurrence}
                    onChange={(e) => setExpRecurrence(e.target.value as ExpenseRecurrence)}
                  >
                    <option value="once">مرة واحدة</option>
                    <option value="monthly">شهري متكرر</option>
                  </select>
                </div>
              </div>
              <div>
                <label htmlFor="exp-date" className="text-xs font-bold block mb-1">
                  تاريخ المصروف (أو بداية الاشتراك)
                </label>
                <input
                  id="exp-date"
                  type="date"
                  required
                  className="of-input text-xs"
                  value={expDate}
                  onChange={(e) => setExpDate(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="exp-notes" className="text-xs font-bold block mb-1">
                  ملاحظات (اختياري)
                </label>
                <textarea
                  id="exp-notes"
                  rows={2}
                  maxLength={300}
                  className="of-input text-xs"
                  placeholder="تفاصيل إضافية..."
                  value={expNotes}
                  onChange={(e) => setExpNotes(e.target.value)}
                />
              </div>
              <button
                type="submit"
                disabled={savingExpense || isReadOnly}
                className="w-full rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] py-2.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {savingExpense ? 'جارٍ الحفظ…' : 'إضافة المصروف'}
              </button>
            </form>
          </section>

          <section className="of-card lg:col-span-2 overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--border)] flex items-center justify-between">
              <h2 className="font-extrabold text-sm">سجل المصاريف التشغيلية</h2>
              <span className="text-xs text-[var(--muted)] font-mono-num">
                {fmtNum(expenses.length)} بند
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-right">
                <thead className="border-b border-[var(--border)] bg-[var(--surface-alt)] text-xs">
                  <tr>
                    <th className="p-3">المصروف</th>
                    <th className="p-3">التصنيف</th>
                    <th className="p-3">السوق</th>
                    <th className="p-3">التاريخ / التكرار</th>
                    <th className="p-3">المبلغ</th>
                    <th className="p-3">إجراء</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {expenses.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-xs text-[var(--muted)]">
                        {loadingExtras
                          ? 'جارٍ تحميل المصاريف…'
                          : 'لا توجد مصاريف تشغيلية مسجّلة بعد.'}
                      </td>
                    </tr>
                  ) : (
                    expenses.map((exp) => (
                      <tr key={exp.id}>
                        <td className="p-3">
                          <div className="font-bold text-xs">{exp.title}</div>
                          {exp.notes && (
                            <div className="text-[11px] text-[var(--muted)]">{exp.notes}</div>
                          )}
                        </td>
                        <td className="p-3 text-xs">
                          {EXPENSE_CATEGORY_LABELS[exp.category] || exp.category}
                        </td>
                        <td className="p-3 text-xs">
                          {exp.market === 'all' ? 'كل الأسواق' : MARKET_NAMES[exp.market] || exp.market}
                        </td>
                        <td className="p-3 text-xs">
                          <div>{fmtDate(exp.expenseDate)}</div>
                          <div className="text-[11px] text-[var(--muted)]">
                            {exp.recurrence === 'monthly' ? 'شهري متكرر' : 'مرة واحدة'}
                          </div>
                        </td>
                        <td className="p-3 font-mono-num text-xs font-extrabold">
                          {fmtEGP(exp.amount)}
                        </td>
                        <td className="p-3">
                          {confirmDeleteId === exp.id ? (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={deletingExpenseId === exp.id || isReadOnly}
                                onClick={() => void handleDeleteExpense(exp.id)}
                                className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white disabled:opacity-50 cursor-pointer"
                              >
                                {deletingExpenseId === exp.id ? 'جارٍ…' : 'تأكيد'}
                              </button>
                              <button
                                type="button"
                                disabled={deletingExpenseId === exp.id}
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded-lg border border-[var(--border)] px-2 py-1 text-[11px] font-bold cursor-pointer"
                              >
                                إلغاء
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={isReadOnly}
                              onClick={() => setConfirmDeleteId(exp.id)}
                              className="rounded-lg border border-rose-300 dark:border-rose-800 px-2.5 py-1 text-[11px] font-bold text-[var(--danger)] hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50 cursor-pointer"
                            >
                              حذف
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {activeTab === 'rules' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <section className="of-card p-5 space-y-4">
            <div>
              <h2 className="font-extrabold text-sm">إضافة / تعديل قاعدة عمولة</h2>
              <p className="text-xs text-[var(--muted)] mt-1">
                تُطبَّق على الطلبات التي لم تصلها تسوية مالية فعلية بعد. استخدم الفئة{' '}
                <code className="font-mono-num">all</code> كقاعدة افتراضية للمنصة.
              </p>
            </div>
            <form onSubmit={(e) => void handleSaveFeeRule(e)} className="space-y-3">
              <div>
                <label htmlFor="rule-market" className="text-xs font-bold block mb-1">
                  المنصة
                </label>
                <select
                  id="rule-market"
                  className="of-input text-xs"
                  value={ruleMarket}
                  onChange={(e) => setRuleMarket(e.target.value as MarketKey)}
                >
                  {MARKET_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {MARKET_NAMES[k] || k}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="rule-cat" className="text-xs font-bold block mb-1">
                  الفئة (أو all للكل)
                </label>
                <input
                  id="rule-cat"
                  className="of-input text-xs"
                  maxLength={40}
                  required
                  value={ruleCat}
                  onChange={(e) => setRuleCat(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="rule-commission" className="text-xs font-bold block mb-1">
                    العمولة (%)
                  </label>
                  <input
                    id="rule-commission"
                    type="number"
                    min="0"
                    max="60"
                    step="0.1"
                    required
                    className="of-input text-xs font-mono-num"
                    value={ruleCommissionPct}
                    onChange={(e) => setRuleCommissionPct(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="rule-rto" className="text-xs font-bold block mb-1">
                    معامل شحن RTO
                  </label>
                  <input
                    id="rule-rto"
                    type="number"
                    min="0"
                    max="5"
                    step="0.1"
                    required
                    className="of-input text-xs font-mono-num"
                    value={ruleRtoMultiplier}
                    onChange={(e) => setRuleRtoMultiplier(e.target.value)}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="rule-fulfillment" className="text-xs font-bold block mb-1">
                    رسوم التجهيز (ج.م)
                  </label>
                  <input
                    id="rule-fulfillment"
                    type="number"
                    min="0"
                    max="10000"
                    step="0.5"
                    className="of-input text-xs font-mono-num"
                    value={ruleFulfillmentFee}
                    onChange={(e) => setRuleFulfillmentFee(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="rule-closing" className="text-xs font-bold block mb-1">
                    رسوم الإغلاق (ج.م)
                  </label>
                  <input
                    id="rule-closing"
                    type="number"
                    min="0"
                    max="10000"
                    step="0.5"
                    className="of-input text-xs font-mono-num"
                    value={ruleClosingFee}
                    onChange={(e) => setRuleClosingFee(e.target.value)}
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={savingRule || isReadOnly}
                className="w-full rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] py-2.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {savingRule ? 'جارٍ الحفظ…' : 'حفظ القاعدة'}
              </button>
            </form>
          </section>

          <section className="of-card lg:col-span-2 overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--border)]">
              <h2 className="font-extrabold text-sm">قواعد العمولات المخصّصة</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-right">
                <thead className="border-b border-[var(--border)] bg-[var(--surface-alt)] text-xs">
                  <tr>
                    <th className="p-3">المنصة</th>
                    <th className="p-3">الفئة</th>
                    <th className="p-3">العمولة</th>
                    <th className="p-3">التجهيز</th>
                    <th className="p-3">الإغلاق</th>
                    <th className="p-3">معامل RTO</th>
                    <th className="p-3">إجراء</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {feeRules.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="p-6 text-center text-xs text-[var(--muted)]">
                        {loadingExtras
                          ? 'جارٍ تحميل القواعد…'
                          : 'لا توجد قواعد مخصّصة بعد — تُستخدم النسب الافتراضية لكل منصة.'}
                      </td>
                    </tr>
                  ) : (
                    feeRules.map((rule) => (
                      <tr key={rule.id}>
                        <td className="p-3 font-bold text-xs">
                          {MARKET_NAMES[rule.market] || rule.market}
                        </td>
                        <td className="p-3 text-xs">
                          {rule.cat === 'all' ? 'الكل (افتراضي)' : rule.cat}
                        </td>
                        <td className="p-3 font-mono-num text-xs font-bold">
                          {fmtPct(rule.commissionPct)}
                        </td>
                        <td className="p-3 font-mono-num text-xs">{fmtEGP(rule.fulfillmentFee)}</td>
                        <td className="p-3 font-mono-num text-xs">{fmtEGP(rule.closingFee)}</td>
                        <td className="p-3 font-mono-num text-xs">×{rule.rtoShipMultiplier}</td>
                        <td className="p-3">
                          <button
                            type="button"
                            onClick={() => populateRuleForEdit(rule)}
                            className="rounded-lg border border-[var(--border)] px-3 py-1 text-[11px] font-bold hover:bg-[var(--surface-alt)] cursor-pointer"
                          >
                            تعديل
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {activeTab === 'settlements' && (
        <section className="of-card p-6 max-w-3xl space-y-4">
          <div>
            <h2 className="font-extrabold text-base">استيراد ملف تسوية المنصات (CSV)</h2>
            <p className="text-xs text-[var(--muted)] mt-1 leading-relaxed">
              استبدل العمولات التقديرية بالرسوم الفعلية المسوّاة من أمازون أو نون أو جوميا أو ترينديول أو كنز.
              الأعمدة المدعومة:{' '}
              <code className="font-mono-num" dir="ltr">
                external_ref, market, commission, shipping_fee, return_penalty, ad_fee, other_fees, vat
              </code>
            </p>
          </div>

          <form onSubmit={(e) => void handleImportSettlement(e)} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="settlement-market" className="text-xs font-bold block mb-1">
                  المنصة الافتراضية (عند خلو عمود السوق)
                </label>
                <select
                  id="settlement-market"
                  className="of-input text-xs"
                  value={settlementMarket}
                  onChange={(e) => setSettlementMarket(e.target.value as '' | MarketKey)}
                >
                  <option value="">قراءة المنصة من داخل ملف CSV</option>
                  {MARKET_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {MARKET_NAMES[k] || k}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="settlement-file" className="text-xs font-bold block mb-1">
                  رفع ملف CSV (حد أقصى ٢ ميجابايت)
                </label>
                <input
                  id="settlement-file"
                  type="file"
                  accept=".csv,text/csv,text/plain"
                  onChange={(e) => void handleSettlementFileChange(e)}
                  className="of-input text-xs file:ml-3 file:rounded-lg file:border-0 file:bg-[var(--surface-alt)] file:px-3 file:py-1 file:text-xs file:font-bold"
                />
                {settlementFileName && (
                  <p className="text-[11px] text-[var(--muted)] mt-1">الملف المحدد: {settlementFileName}</p>
                )}
              </div>
            </div>

            <div>
              <label htmlFor="settlement-csv" className="text-xs font-bold block mb-1">
                محتوى CSV (حتى ٢٠٠٠ صف)
              </label>
              <textarea
                id="settlement-csv"
                rows={7}
                dir="ltr"
                className="of-input text-xs font-mono-num"
                placeholder={'external_ref,market,commission,shipping_fee,return_penalty,ad_fee,other_fees,vat\n402-1234567-1234567,a,120,45,0,15,5,16.8'}
                value={settlementCsv}
                onChange={(e) => setSettlementCsv(e.target.value)}
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={importingCsv || isReadOnly || !settlementCsv.trim()}
                className="rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] px-5 py-2.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {importingCsv ? 'جارٍ الاستيراد والمطابقة…' : 'استيراد التسوية'}
              </button>
              {settlementCsv && (
                <button
                  type="button"
                  disabled={importingCsv}
                  onClick={() => {
                    setSettlementCsv('');
                    setSettlementFileName('');
                    setImportResult(null);
                  }}
                  className="rounded-xl border border-[var(--border)] px-4 py-2.5 text-xs font-bold hover:bg-[var(--surface-alt)] cursor-pointer"
                >
                  مسح المحتوى
                </button>
              )}
            </div>
          </form>

          {importResult && (
            <div
              role="status"
              className="rounded-xl border border-[var(--border)] bg-[var(--surface-alt)] p-4 space-y-2 text-xs"
            >
              <div className="font-extrabold">نتيجة الاستيراد</div>
              <div className="flex flex-wrap gap-4 font-mono-num">
                <span>طلبات مطابقة: <strong>{fmtNum(importResult.matchedOrders)}</strong></span>
                <span>بنود رسوم مُدرجة: <strong>{fmtNum(importResult.feeLinesInserted)}</strong></span>
                <span>غير مطابقة: <strong>{fmtNum(importResult.unmatchedCount)}</strong></span>
              </div>
              {importResult.unmatchedRefs.length > 0 && (
                <div>
                  <span className="text-[var(--muted)]">أمثلة مراجع غير مطابقة: </span>
                  <span className="font-mono-num" dir="ltr">
                    {importResult.unmatchedRefs.slice(0, 10).join(', ')}
                  </span>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </AppShell>
  );
}
