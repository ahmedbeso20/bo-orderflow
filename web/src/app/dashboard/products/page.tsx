'use client';

import React, { useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { ConfirmDialog, ModalDialog } from '@/components/ConfirmDialog';
import { api, ApiError, downloadAuthedFile } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtDate, fmtEGP, fmtNum, formatOutboxStatusAr, MARKET_NAMES } from '@/lib/format';
import type { Product } from '@/lib/types';

const MARKET_KEYS = Object.keys(MARKET_NAMES);

interface GalleryImage {
  id: number;
  url: string;
  role?: string;
  preset?: string;
  createdAt?: string;
}

interface FifoBatch {
  id: number;
  batchCode: string;
  qtyInitial: number;
  qtyRemaining: number;
  unitCost: number;
  inboundShipPerUnit: number;
  customsOtherPerUnit: number;
  landedUnitCost: number;
  purchasedAt?: string;
  notes?: string;
}

interface ChannelLink {
  platform: string;
  channelSku: string;
  externalId: string;
  syncStatus?: string;
  lastError?: string;
}

type DetailTab = 'images' | 'batches' | 'channels';

function approvalBadge(status?: string) {
  if (status === 'approved') return { label: 'معتمد ✓', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' };
  if (status === 'rejected') return { label: 'مرفوض', cls: 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300' };
  return { label: 'قيد المراجعة', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' };
}

export default function ProductsPage() {
  const { data: boot, error: bootError, reload } = useBootstrap();
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [sku, setSku] = useState('');
  const [cat, setCat] = useState('عام');
  const [price, setPrice] = useState('');
  const [cost, setCost] = useState('');
  const [stock, setStock] = useState('10');
  const [markets, setMarkets] = useState<string[]>(['a', 'n']);
  const [image, setImage] = useState('');
  const [uploadingImg, setUploadingImg] = useState(false);
  const [savingProduct, setSavingProduct] = useState(false);
  const [importingCsv, setImportingCsv] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);

  const [pendingDelete, setPendingDelete] = useState<Product | null>(null);

  // Advanced product modal (gallery / FIFO batches / per-channel links & safety stock)
  const [detailProduct, setDetailProduct] = useState<Product | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('images');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailMsg, setDetailMsg] = useState('');
  const [detailErr, setDetailErr] = useState('');
  const [gallery, setGallery] = useState<GalleryImage[]>([]);
  const [batches, setBatches] = useState<FifoBatch[]>([]);
  const [batchForm, setBatchForm] = useState({
    batchCode: '',
    qty: '10',
    unitCost: '',
    inboundShipPerUnit: '0',
    customsOtherPerUnit: '0',
    notes: '',
    addToStock: true
  });
  const [safetyStock, setSafetyStock] = useState('0');
  const [autoPushStock, setAutoPushStock] = useState(true);
  const [channelDrafts, setChannelDrafts] = useState<Record<string, { channelSku: string; externalId: string; syncStatus?: string; lastError?: string }>>({});

  const [csvText, setCsvText] = useState('');
  const [showCsv, setShowCsv] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const qLower = query.trim().toLowerCase();
  const products: Product[] = (boot?.products || []).filter(
    (p) =>
      !qLower ||
      p.name.toLowerCase().includes(qLower) ||
      p.sku.toLowerCase().includes(qLower) ||
      (p.cat || '').toLowerCase().includes(qLower)
  );

  function resetForm() {
    setEditingId(null);
    setName('');
    setSku('');
    setCat('عام');
    setPrice('');
    setCost('');
    setStock('10');
    setMarkets(['a', 'n']);
    setImage('');
  }

  function startEdit(p: Product) {
    setEditingId(p.id);
    setName(p.name);
    setSku(p.sku);
    setCat(p.cat || 'عام');
    setPrice(String(p.price));
    setCost(String(p.cost));
    setStock(String(p.stock));
    setMarkets(MARKET_KEYS.filter((k) => (p.markets || '').includes(k)));
    setImage(p.image || '');
    setNotice('');
    setError('');
  }

  function toggleMarket(k: string) {
    setMarkets((prev) => (prev.includes(k) ? prev.filter((x) => x !== k) : [...prev, k]));
  }

  async function readFileAsDataUrl(file: File): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('تعذر قراءة الصورة'));
      reader.readAsDataURL(file);
    });
  }

  async function handleImagePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingImg(true);
    setError('');
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const res = await api.post<{ url?: string; image?: string }>('/api/products/upload-image', { dataUrl });
      setImage(res.url || res.image || '');
      setNotice('تم رفع صورة المنتج بنجاح ✓');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر رفع الصورة');
    } finally {
      setUploadingImg(false);
      e.target.value = '';
    }
  }

  async function openDetails(p: Product, initialTab: DetailTab = 'images') {
    setDetailProduct(p);
    setDetailTab(initialTab);
    setDetailMsg('');
    setDetailErr('');
    setBatchForm({
      batchCode: '',
      qty: '10',
      unitCost: String(p.cost || 0),
      inboundShipPerUnit: '0',
      customsOtherPerUnit: '0',
      notes: '',
      addToStock: true
    });
    setDetailLoading(true);
    try {
      const [imgRes, batchRes, chRes] = await Promise.all([
        api.get<{ images?: GalleryImage[] }>(`/api/products/${p.id}/images`),
        api.get<{ batches?: FifoBatch[] }>(`/api/products/${p.id}/batches`),
        api.get<{ safetyStock?: number; autoPushStock?: boolean; links?: ChannelLink[]; channels?: ChannelLink[] }>(`/api/products/${p.id}/channels`)
      ]);
      setGallery(imgRes.images || []);
      setBatches(batchRes.batches || []);
      setSafetyStock(String(chRes.safetyStock ?? 0));
      setAutoPushStock(chRes.autoPushStock !== false);
      const list = chRes.channels || chRes.links || [];
      const drafts: Record<string, { channelSku: string; externalId: string; syncStatus?: string; lastError?: string }> = {};
      for (const mk of MARKET_KEYS) {
        const found = list.find((x) => x.platform === mk);
        drafts[mk] = {
          channelSku: found?.channelSku || '',
          externalId: found?.externalId || '',
          syncStatus: found?.syncStatus,
          lastError: found?.lastError
        };
      }
      setChannelDrafts(drafts);
    } catch (err) {
      setDetailErr(err instanceof ApiError ? err.message : 'تعذر تحميل تفاصيل المنتج');
    } finally {
      setDetailLoading(false);
    }
  }

  async function uploadGalleryImage(e: React.ChangeEvent<HTMLInputElement>, role: 'main' | 'gallery') {
    const file = e.target.files?.[0];
    if (!file || !detailProduct) return;
    setDetailBusy(true);
    setDetailErr('');
    setDetailMsg('');
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const res = await api.post<{ images?: GalleryImage[] }>(`/api/products/${detailProduct.id}/images`, { dataUrl, role });
      setGallery(res.images || []);
      setDetailMsg('تمت إضافة الصورة إلى المعرض بنجاح ✓');
      await reload();
    } catch (err) {
      setDetailErr(err instanceof ApiError ? err.message : 'تعذر رفع الصورة');
    } finally {
      setDetailBusy(false);
      e.target.value = '';
    }
  }

  async function setMainGalleryImage(imageId: number) {
    if (!detailProduct) return;
    setDetailBusy(true);
    setDetailErr('');
    setDetailMsg('');
    try {
      const res = await api.put<{ images?: GalleryImage[] }>(`/api/products/${detailProduct.id}/images/${imageId}/main`, {});
      setGallery(res.images || []);
      setDetailMsg('تم تعيين الصورة كصورة رئيسية ✓');
      await reload();
    } catch (err) {
      setDetailErr(err instanceof ApiError ? err.message : 'تعذر تعيين الصورة الرئيسية');
    } finally {
      setDetailBusy(false);
    }
  }

  async function deleteGalleryImage(imageId: number) {
    if (!detailProduct) return;
    setDetailBusy(true);
    setDetailErr('');
    setDetailMsg('');
    try {
      const res = await api.del<{ images?: GalleryImage[] }>(`/api/products/${detailProduct.id}/images/${imageId}`);
      setGallery(res.images || []);
      setDetailMsg('تم حذف الصورة من المعرض');
      await reload();
    } catch (err) {
      setDetailErr(err instanceof ApiError ? err.message : 'تعذر حذف الصورة');
    } finally {
      setDetailBusy(false);
    }
  }

  async function addFifoBatch(e: React.FormEvent) {
    e.preventDefault();
    if (!detailProduct) return;
    setDetailBusy(true);
    setDetailErr('');
    setDetailMsg('');
    try {
      await api.post(`/api/products/${detailProduct.id}/batches`, {
        batchCode: batchForm.batchCode.trim() || undefined,
        qty: Number(batchForm.qty),
        unitCost: Number(batchForm.unitCost),
        inboundShipPerUnit: Number(batchForm.inboundShipPerUnit || 0),
        customsOtherPerUnit: Number(batchForm.customsOtherPerUnit || 0),
        notes: batchForm.notes.trim(),
        addToStock: batchForm.addToStock
      });
      const batchRes = await api.get<{ batches?: FifoBatch[] }>(`/api/products/${detailProduct.id}/batches`);
      setBatches(batchRes.batches || []);
      setBatchForm((p) => ({ ...p, batchCode: '', qty: '10', notes: '' }));
      setDetailMsg('تم تسجيل دُفعة المخزون FIFO بنجاح ✓');
      await reload();
    } catch (err) {
      setDetailErr(err instanceof ApiError ? err.message : 'تعذر تسجيل الدُفعة');
    } finally {
      setDetailBusy(false);
    }
  }

  async function deleteFifoBatch(batchId: number) {
    if (!detailProduct) return;
    setDetailBusy(true);
    setDetailErr('');
    setDetailMsg('');
    try {
      await api.del(`/api/batches/${batchId}`);
      setBatches((prev) => prev.filter((b) => b.id !== batchId));
      setDetailMsg('تم حذف دُفعة المخزون');
    } catch (err) {
      setDetailErr(err instanceof ApiError ? err.message : 'تعذر حذف الدُفعة');
    } finally {
      setDetailBusy(false);
    }
  }

  async function saveChannels(e: React.FormEvent) {
    e.preventDefault();
    if (!detailProduct) return;
    setDetailBusy(true);
    setDetailErr('');
    setDetailMsg('');
    try {
      const channelsPayload: Record<string, { channelSku: string; externalId: string }> = {};
      for (const mk of MARKET_KEYS) {
        const d = channelDrafts[mk];
        channelsPayload[mk] = {
          channelSku: (d?.channelSku || '').trim(),
          externalId: (d?.externalId || '').trim()
        };
      }
      const res = await api.put<{ links?: ChannelLink[]; channels?: ChannelLink[] }>(`/api/products/${detailProduct.id}/channels`, {
        safetyStock: Math.max(0, Number(safetyStock) || 0),
        autoPushStock,
        channels: channelsPayload
      });
      const list = res.channels || res.links || [];
      const nextDrafts: Record<string, { channelSku: string; externalId: string; syncStatus?: string; lastError?: string }> = {};
      for (const mk of MARKET_KEYS) {
        const found = list.find((x) => x.platform === mk);
        nextDrafts[mk] = {
          channelSku: found?.channelSku || '',
          externalId: found?.externalId || '',
          syncStatus: found?.syncStatus,
          lastError: found?.lastError
        };
      }
      setChannelDrafts(nextDrafts);
      setDetailMsg('تم حفظ أكواد القنوات ومخزون الأمان بنجاح ✓');
      await reload();
    } catch (err) {
      setDetailErr(err instanceof ApiError ? err.message : 'تعذر حفظ إعدادات القنوات');
    } finally {
      setDetailBusy(false);
    }
  }

  async function saveProduct(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setSavingProduct(true);
    const marketStr = markets.length ? markets.join('') : 'a';
    const payload = {
      name: name.trim(),
      sku: sku.trim() || `SKU-${Date.now().toString(36).toUpperCase()}`,
      cat: cat.trim() || 'عام',
      price: Number(price),
      cost: Number(cost || Math.round(Number(price) * 0.6)),
      stock: Number(stock || 0),
      markets: marketStr,
      image: image.trim()
    };
    try {
      if (editingId) {
        await api.put(`/api/products/${editingId}`, payload);
        setNotice('تم تحديث بيانات المنتج بنجاح ✓');
      } else {
        await api.post('/api/products', payload);
        setNotice('تم إضافة المنتج بنجاح ✓');
      }
      resetForm();
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر حفظ المنتج');
    } finally {
      setSavingProduct(false);
    }
  }

  async function confirmDeleteProduct() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    setError('');
    setNotice('');
    try {
      await api.del(`/api/products/${target.id}`);
      if (editingId === target.id) resetForm();
      if (detailProduct?.id === target.id) setDetailProduct(null);
      setNotice('تم حذف المنتج بنجاح');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر حذف المنتج');
    }
  }

  async function handleCsvImport(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setImportingCsv(true);
    try {
      const res = await api.post<{ imported: number; updated: number; skipped: number }>('/api/products/import', {
        csv: csvText
      });
      setNotice(`تم استيراد ${res.imported} منتج وتحديث ${res.updated} منتج (تخطي ${res.skipped})`);
      setCsvText('');
      setShowCsv(false);
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر استيراد CSV');
    } finally {
      setImportingCsv(false);
    }
  }

  async function handleCsvExport() {
    setError('');
    setExportingCsv(true);
    try {
      await downloadAuthedFile('/api/products/export.csv', 'orderflow-products.csv');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تصدير المنتجات');
    } finally {
      setExportingCsv(false);
    }
  }

  async function quickRestock(id: number) {
    setError('');
    try {
      await api.post(`/api/products/${id}/restock`, { qty: 10 });
      setNotice('تمت إضافة +10 للمخزون وجدولة دفعه للأسواق المربوطة ✓');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تزويد المخزون');
    }
  }

  return (
    <AppShell
      title="المنتجات والمخزون الموحّد"
      subtitle="إدارة الكتالوج، معرض الصور، دُفعات FIFO، أكواد القنوات ومخزون الأمان"
      user={boot?.me}
      error={bootError}
      onRetry={() => void reload()}
    >
      <div className="flex flex-wrap items-center gap-3 mb-5">
        <input
          aria-label="البحث في المنتجات"
          className="of-input max-w-xs"
          placeholder="ابحث بالاسم أو كود SKU أو الفئة..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          onClick={() => setShowCsv((v) => !v)}
          className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-xs font-bold"
        >
          📤 استيراد CSV مجمّع
        </button>
        <button
          type="button"
          disabled={exportingCsv}
          onClick={() => void handleCsvExport()}
          className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-xs font-bold disabled:opacity-60"
        >
          {exportingCsv ? 'جارٍ التصدير...' : '📥 تصدير CSV'}
        </button>
      </div>

      {notice && <p role="status" className="mb-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 p-3 text-sm font-bold text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="mb-4 rounded-xl bg-rose-50 dark:bg-rose-950/30 p-3 text-sm font-bold text-[var(--danger)]">{error}</p>}

      {showCsv && (
        <form onSubmit={handleCsvImport} className="of-card p-5 mb-6 space-y-3">
          <h2 className="font-bold text-sm">استيراد منتجات مجمّع (CSV)</h2>
          <label htmlFor="prod-csv-text" className="text-xs text-[var(--muted)] block">
            الأعمدة المدعومة: SKU, name, cat, price, cost, stock, markets
          </label>
          <textarea
            id="prod-csv-text"
            rows={5}
            dir="ltr"
            className="of-input font-mono-num text-xs"
            placeholder={'SKU,الاسم,الفئة,السعر,التكلفة,المخزون,الأسواق\nCSV-101,سماعة بلوتوث برو,إلكترونيات,950,580,25,"أمازون,نون"'}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            required
          />
          <button type="submit" disabled={importingCsv} className="rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white disabled:opacity-60">
            {importingCsv ? 'جارٍ الاستيراد...' : 'تنفيذ الاستيراد'}
          </button>
        </form>
      )}

      <form onSubmit={saveProduct} className="of-card p-5 mb-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-extrabold text-sm">{editingId ? 'تعديل المنتج' : 'إضافة منتج جديد'}</h2>
          {editingId && (
            <button type="button" onClick={resetForm} className="text-xs font-bold text-[var(--muted)]">
              إلغاء التعديل ✕
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <div className="md:col-span-2">
            <label htmlFor="prod-name" className="text-xs font-bold block mb-1">اسم المنتج</label>
            <input id="prod-name" className="of-input" value={name} onChange={(e) => setName(e.target.value)} required />
          </div>
          <div>
            <label htmlFor="prod-sku" className="text-xs font-bold block mb-1">SKU</label>
            <input id="prod-sku" className="of-input" dir="ltr" value={sku} onChange={(e) => setSku(e.target.value)} placeholder="تلقائي" />
          </div>
          <div>
            <label htmlFor="prod-cat" className="text-xs font-bold block mb-1">الفئة</label>
            <input id="prod-cat" className="of-input" value={cat} onChange={(e) => setCat(e.target.value)} placeholder="إلكترونيات" />
          </div>
          <div>
            <label htmlFor="prod-price" className="text-xs font-bold block mb-1">السعر (ج.م)</label>
            <input id="prod-price" type="number" className="of-input" value={price} onChange={(e) => setPrice(e.target.value)} required />
          </div>
          <div>
            <label htmlFor="prod-cost" className="text-xs font-bold block mb-1">التكلفة (ج.م)</label>
            <input id="prod-cost" type="number" className="of-input" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="اختياري" />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-6 gap-3 items-center">
          <div>
            <label htmlFor="prod-stock" className="text-xs font-bold block mb-1">المخزون</label>
            <input id="prod-stock" type="number" className="of-input" value={stock} onChange={(e) => setStock(e.target.value)} required />
          </div>
          <fieldset className="md:col-span-3">
            <legend className="text-xs font-bold block mb-1">الأسواق المنشور عليها</legend>
            <div className="flex flex-wrap gap-3 pt-1">
              {MARKET_KEYS.map((k) => (
                <label key={k} className="flex items-center gap-1.5 text-xs font-bold cursor-pointer">
                  <input type="checkbox" checked={markets.includes(k)} onChange={() => toggleMarket(k)} />
                  <span>{MARKET_NAMES[k]}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="md:col-span-2 flex items-center gap-2">
            <label className="rounded-xl border border-[var(--border)] px-3 py-2 text-xs font-bold cursor-pointer hover:bg-[var(--surface-alt)] shrink-0">
              {uploadingImg ? 'جارٍ الرفع...' : '📷 رفع صورة'}
              <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => void handleImagePick(e)} />
            </label>
            {image && (
              <img src={image} alt="معاينة المنتج" className="h-10 w-10 rounded-lg object-cover border border-[var(--border)]" />
            )}
            <button type="submit" disabled={savingProduct} className="mr-auto rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white shrink-0 disabled:opacity-60">
              {savingProduct ? 'جارٍ الحفظ...' : editingId ? 'حفظ التعديلات' : '+ إضافة منتج'}
            </button>
          </div>
        </div>
      </form>

      <div className="of-card overflow-x-auto">
        <table className="w-full text-sm text-right">
          <thead className="border-b border-[var(--border)] bg-[var(--surface-alt)] text-xs">
            <tr>
              <th className="p-3">المنتج</th>
              <th className="p-3">SKU</th>
              <th className="p-3">السعر / التكلفة</th>
              <th className="p-3">المخزون</th>
              <th className="p-3">الاعتماد</th>
              <th className="p-3">إجراءات</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border)]">
            {products.length === 0 ? (
              <tr>
                <td colSpan={6} className="p-8 text-center text-xs text-[var(--muted)]">
                  لا توجد منتجات مطابقة للبحث حاليًا — أضف منتجك الأول أو استورد ملف CSV.
                </td>
              </tr>
            ) : (
              products.map((p) => {
                const badge = approvalBadge(p.approvalStatus);
                return (
                  <tr key={p.id}>
                    <td className="p-3">
                      <div className="flex items-center gap-2.5">
                        {p.image && (
                          <img src={p.image} alt={p.name} className="h-9 w-9 rounded-lg object-cover border border-[var(--border)] shrink-0" />
                        )}
                        <div>
                          <div className="font-bold">{p.name}</div>
                          <div className="text-[11px] text-[var(--muted)]">{p.cat || 'عام'} · {(p.markets || '').split('').map((m) => MARKET_NAMES[m] || m).join('، ')}</div>
                        </div>
                      </div>
                    </td>
                    <td className="p-3 font-mono-num text-xs" dir="ltr">{p.sku}</td>
                    <td className="p-3 font-mono-num">
                      <div className="font-bold">{fmtEGP(p.price)}</div>
                      <div className="text-[11px] text-[var(--muted)]">تكلفة: {fmtEGP(p.cost)}</div>
                    </td>
                    <td className="p-3 font-mono-num font-bold">{fmtNum(p.stock)}</td>
                    <td className="p-3">
                      <span className={`inline-block rounded-lg px-2 py-0.5 text-[11px] font-bold ${badge.cls}`}>{badge.label}</span>
                      {p.rejectReason && <div className="text-[10px] text-rose-600 mt-0.5">{p.rejectReason}</div>}
                    </td>
                    <td className="p-3 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => void quickRestock(p.id)}
                        className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-bold hover:bg-[var(--surface-alt)]"
                        aria-label={`تزويد مخزون ${p.name} بمقدار 10`}
                      >
                        +10
                      </button>
                      <button
                        type="button"
                        onClick={() => void openDetails(p, 'images')}
                        className="rounded-lg border border-[#0C5CA4]/40 px-2.5 py-1 text-xs font-bold text-[var(--primary)] hover:bg-[#0C5CA4]/10"
                      >
                        صور / FIFO / قنوات
                      </button>
                      <button
                        type="button"
                        onClick={() => startEdit(p)}
                        className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-bold hover:bg-[var(--surface-alt)]"
                      >
                        تعديل
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingDelete(p)}
                        className="rounded-lg border border-rose-500/40 px-2.5 py-1 text-xs font-bold text-rose-600"
                      >
                        حذف
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={`حذف المنتج: ${pendingDelete?.name || ''}`}
        description="سيتم حذف المنتج وجميع صوره المرتبطة نهائيًا. لا يمكن التراجع عن هذا الإجراء."
        confirmLabel="تأكيد الحذف"
        cancelLabel="إلغاء"
        destructive
        onConfirm={() => void confirmDeleteProduct()}
        onCancel={() => setPendingDelete(null)}
      />

      <ModalDialog
        open={Boolean(detailProduct)}
        title={`إدارة متقدمة — ${detailProduct?.name || ''}`}
        onClose={() => setDetailProduct(null)}
        maxWidthClass="max-w-2xl"
      >
        <div className="flex flex-wrap gap-2 border-b border-[var(--border)] pb-3">
          {([
            ['images', `🖼️ معرض الصور (${gallery.length}/7)`],
            ['batches', `📦 دُفعات التكلفة FIFO (${batches.length})`],
            ['channels', '🔗 القنوات ومخزون الأمان']
          ] as Array<[DetailTab, string]>).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => { setDetailTab(k); setDetailMsg(''); setDetailErr(''); }}
              className={`rounded-xl px-3.5 py-1.5 text-xs font-bold ${
                detailTab === k ? 'bg-[#0C5CA4] text-white' : 'border border-[var(--border)] bg-[var(--surface-alt)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {detailMsg && <p role="status" className="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 p-2.5 text-xs font-bold text-emerald-700 dark:text-emerald-300">{detailMsg}</p>}
        {detailErr && <p role="alert" className="rounded-xl bg-rose-50 dark:bg-rose-950/30 p-2.5 text-xs font-bold text-[var(--danger)]">{detailErr}</p>}

        {detailLoading ? (
          <p className="text-xs text-[var(--muted)] py-6 text-center">جارٍ تحميل البيانات...</p>
        ) : detailTab === 'images' ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <label className="rounded-xl bg-[#0C5CA4] px-4 py-2 text-xs font-bold text-white cursor-pointer hover:bg-[#094a85]">
                {detailBusy ? 'جارٍ الرفع...' : '+ رفع صورة للمعرض'}
                <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" disabled={detailBusy || gallery.length >= 7} onChange={(e) => void uploadGalleryImage(e, 'gallery')} />
              </label>
              <label className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold cursor-pointer hover:bg-[var(--surface-alt)]">
                رفع وتعيين كرئيسية
                <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" disabled={detailBusy || gallery.length >= 7} onChange={(e) => void uploadGalleryImage(e, 'main')} />
              </label>
              <span className="text-[11px] text-[var(--muted)]">الحد الأقصى ٧ صور (PNG/JPG/WebP)</span>
            </div>
            {gallery.length === 0 ? (
              <p className="text-xs text-[var(--muted)] text-center py-6 border border-dashed border-[var(--border)] rounded-xl">
                لا توجد صور مضافة في معرض هذا المنتج بعد.
              </p>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {gallery.map((img) => (
                  <div key={img.id} className="rounded-xl border border-[var(--border)] overflow-hidden bg-[var(--surface-alt)]/40 flex flex-col">
                    <img src={img.url} alt="صورة المنتج" className="h-32 w-full object-cover bg-white" />
                    <div className="p-2 flex items-center justify-between gap-1 text-[11px]">
                      {img.role === 'main' ? (
                        <span className="rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 px-1.5 py-0.5 font-bold">رئيسية</span>
                      ) : (
                        <button
                          type="button"
                          disabled={detailBusy}
                          onClick={() => void setMainGalleryImage(img.id)}
                          className="font-bold text-[var(--primary)] hover:underline disabled:opacity-50"
                        >
                          تعيين كرئيسية
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={detailBusy}
                        onClick={() => void deleteGalleryImage(img.id)}
                        className="font-bold text-rose-600 hover:underline disabled:opacity-50"
                      >
                        حذف
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : detailTab === 'batches' ? (
          <div className="space-y-4">
            <form onSubmit={addFifoBatch} className="rounded-xl border border-[var(--border)] p-4 space-y-3">
              <strong className="text-xs block">إضافة دُفعة توريد جديدة (FIFO)</strong>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <div>
                  <label htmlFor="batch-code" className="text-[11px] font-bold block mb-1">كود الدُفعة</label>
                  <input id="batch-code" dir="ltr" className="of-input text-xs py-1.5" placeholder="تلقائي" value={batchForm.batchCode} onChange={(e) => setBatchForm((p) => ({ ...p, batchCode: e.target.value }))} />
                </div>
                <div>
                  <label htmlFor="batch-qty" className="text-[11px] font-bold block mb-1">الكمية</label>
                  <input id="batch-qty" type="number" min={1} className="of-input text-xs py-1.5 font-mono-num" value={batchForm.qty} onChange={(e) => setBatchForm((p) => ({ ...p, qty: e.target.value }))} required />
                </div>
                <div>
                  <label htmlFor="batch-cost" className="text-[11px] font-bold block mb-1">تكلفة الوحدة (ج.م)</label>
                  <input id="batch-cost" type="number" min={0} step="0.01" className="of-input text-xs py-1.5 font-mono-num" value={batchForm.unitCost} onChange={(e) => setBatchForm((p) => ({ ...p, unitCost: e.target.value }))} required />
                </div>
                <div>
                  <label htmlFor="batch-ship" className="text-[11px] font-bold block mb-1">شحن توريد للوحدة</label>
                  <input id="batch-ship" type="number" min={0} step="0.01" className="of-input text-xs py-1.5 font-mono-num" value={batchForm.inboundShipPerUnit} onChange={(e) => setBatchForm((p) => ({ ...p, inboundShipPerUnit: e.target.value }))} />
                </div>
                <div>
                  <label htmlFor="batch-customs" className="text-[11px] font-bold block mb-1">جمارك/مصاريف للوحدة</label>
                  <input id="batch-customs" type="number" min={0} step="0.01" className="of-input text-xs py-1.5 font-mono-num" value={batchForm.customsOtherPerUnit} onChange={(e) => setBatchForm((p) => ({ ...p, customsOtherPerUnit: e.target.value }))} />
                </div>
                <div>
                  <label htmlFor="batch-notes" className="text-[11px] font-bold block mb-1">ملاحظات</label>
                  <input id="batch-notes" className="of-input text-xs py-1.5" value={batchForm.notes} onChange={(e) => setBatchForm((p) => ({ ...p, notes: e.target.value }))} />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
                  <input type="checkbox" checked={batchForm.addToStock} onChange={(e) => setBatchForm((p) => ({ ...p, addToStock: e.target.checked }))} />
                  <span>إضافة الكمية تلقائيًا إلى المخزون الحالي</span>
                </label>
                <button type="submit" disabled={detailBusy} className="rounded-xl bg-[#0C5CA4] px-4 py-2 text-xs font-bold text-white disabled:opacity-60">
                  {detailBusy ? 'جارٍ التسجيل...' : '+ تسجيل دُفعة'}
                </button>
              </div>
            </form>
            <div className="overflow-x-auto rounded-xl border border-[var(--border)]">
              <table className="w-full text-xs text-right">
                <thead className="bg-[var(--surface-alt)]">
                  <tr>
                    <th className="p-2.5">الكود</th>
                    <th className="p-2.5">المتبقي / الأصلي</th>
                    <th className="p-2.5">التكلفة الواصلة</th>
                    <th className="p-2.5">تاريخ التوريد</th>
                    <th className="p-2.5">إجراء</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {batches.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="p-4 text-center text-[var(--muted)]">لا توجد دُفعات FIFO مسجّلة لهذا المنتج بعد.</td>
                    </tr>
                  ) : (
                    batches.map((b) => (
                      <tr key={b.id}>
                        <td className="p-2.5 font-mono-num font-bold" dir="ltr">{b.batchCode || `#${b.id}`}</td>
                        <td className="p-2.5 font-mono-num">{fmtNum(b.qtyRemaining)} / {fmtNum(b.qtyInitial)}</td>
                        <td className="p-2.5 font-mono-num font-bold">{fmtEGP(b.landedUnitCost)}</td>
                        <td className="p-2.5 text-[var(--muted)]">{fmtDate(b.purchasedAt)}</td>
                        <td className="p-2.5">
                          <button type="button" disabled={detailBusy} onClick={() => void deleteFifoBatch(b.id)} className="text-rose-600 font-bold disabled:opacity-50">
                            حذف
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <form onSubmit={saveChannels} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl bg-[var(--surface-alt)]/60 p-3.5 items-center">
              <div>
                <label htmlFor="ch-safety-stock" className="text-xs font-bold block mb-1">مخزون الأمان (Safety Stock)</label>
                <input id="ch-safety-stock" type="number" min={0} className="of-input text-xs py-1.5 font-mono-num" value={safetyStock} onChange={(e) => setSafetyStock(e.target.value)} />
              </div>
              <label className="flex items-center gap-2 text-xs font-bold cursor-pointer pt-4">
                <input type="checkbox" checked={autoPushStock} onChange={(e) => setAutoPushStock(e.target.checked)} />
                <span>دفع تلقائي لتحديثات المخزون إلى القنوات المربوطة</span>
              </label>
            </div>
            <div className="space-y-2.5">
              {MARKET_KEYS.map((mk) => {
                const d = channelDrafts[mk] || { channelSku: '', externalId: '' };
                return (
                  <div key={mk} className="rounded-xl border border-[var(--border)] p-3 grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                    <div className="text-xs">
                      <div className="font-extrabold">{MARKET_NAMES[mk]}</div>
                      {d.syncStatus && (
                        <div className="text-[10px] text-[var(--muted)]">الحالة: {formatOutboxStatusAr(d.syncStatus)}</div>
                      )}
                      {d.lastError && <div className="text-[10px] text-rose-600 truncate" title={d.lastError}>{d.lastError}</div>}
                    </div>
                    <div>
                      <label htmlFor={`ch-sku-${mk}`} className="text-[10px] font-bold block mb-0.5">Channel SKU</label>
                      <input
                        id={`ch-sku-${mk}`}
                        dir="ltr"
                        className="of-input text-xs py-1.5 font-mono-num"
                        placeholder="اتركه فارغًا لفك الربط"
                        value={d.channelSku}
                        onChange={(e) => setChannelDrafts((prev) => ({ ...prev, [mk]: { ...d, channelSku: e.target.value } }))}
                      />
                    </div>
                    <div>
                      <label htmlFor={`ch-ext-${mk}`} className="text-[10px] font-bold block mb-0.5">المعرّف الخارجي (اختياري)</label>
                      <input
                        id={`ch-ext-${mk}`}
                        dir="ltr"
                        className="of-input text-xs py-1.5 font-mono-num"
                        placeholder="ASIN / Offer ID"
                        value={d.externalId}
                        onChange={(e) => setChannelDrafts((prev) => ({ ...prev, [mk]: { ...d, externalId: e.target.value } }))}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            <button type="submit" disabled={detailBusy} className="rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white disabled:opacity-60">
              {detailBusy ? 'جارٍ الحفظ...' : 'حفظ إعدادات القنوات ومخزون الأمان'}
            </button>
          </form>
        )}
      </ModalDialog>
    </AppShell>
  );
}
