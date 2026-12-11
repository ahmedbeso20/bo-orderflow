'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { api, ApiError, downloadAuthedFile } from '@/lib/api';
import { useBootstrap } from '@/lib/useBootstrap';
import { fmtDate, fmtNum } from '@/lib/format';

export default function SettingsPage() {
  const router = useRouter();
  const { data: boot, error: bootError, reload } = useBootstrap();

  // بيانات المتجر
  const [storeName, setStoreName] = useState('');
  const [storeEmail, setStoreEmail] = useState('');
  const [storePhone, setStorePhone] = useState('');
  const [taxId, setTaxId] = useState('');
  const [instaPayHandle, setInstaPayHandle] = useState('');
  const [profileCurrentPw, setProfileCurrentPw] = useState('');
  const [profileTotp, setProfileTotp] = useState('');

  // المصادقة الثنائية 2FA
  const [totpSecret, setTotpSecret] = useState('');
  const [totpQrSvg, setTotpQrSvg] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [remainingRecovery, setRemainingRecovery] = useState<number | null>(null);
  const [reconfigPw, setReconfigPw] = useState('');
  const [reconfigCode, setReconfigCode] = useState('');
  const [disablePw, setDisablePw] = useState('');
  const [disableCode, setDisableCode] = useState('');

  // كلمة المرور والجلسات
  const [curPw, setCurPw] = useState('');
  const [nextPw, setNextPw] = useState('');
  const [pwTotp, setPwTotp] = useState('');

  // توثيق البريد والهاتف
  const [emailToken, setEmailToken] = useState('');
  const [phoneOtp, setPhoneOtp] = useState('');

  // حذف الحساب (قانون 151/2020)
  const [deletePw, setDeletePw] = useState('');
  const [delete2fa, setDelete2fa] = useState('');

  const [confirmDemoReset, setConfirmDemoReset] = useState(false);
  const [confirmSeedDelete, setConfirmSeedDelete] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const origEmail = boot?.settings?.storeEmail || boot?.settings?.email || boot?.me?.email || '';
  const origPhone = boot?.settings?.storePhone || boot?.settings?.phone || boot?.me?.phone || '';
  const isDemo = Boolean(boot?.me?.isDemo || boot?.me?.is_demo);

  const load2faStatus = useCallback(async () => {
    try {
      const res = await api.get<{ enabled?: boolean; remainingRecoveryCodes?: number }>('/api/account/2fa/status');
      if (typeof res.remainingRecoveryCodes === 'number') {
        setRemainingRecovery(res.remainingRecoveryCodes);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    const s = boot?.settings;
    if (!s && !boot?.me) return;
    setStoreName(s?.storeName || boot?.me?.storeName || '');
    setStoreEmail(s?.storeEmail || s?.email || boot?.me?.email || '');
    setStorePhone(s?.storePhone || s?.phone || boot?.me?.phone || '');
    setTaxId(s?.taxId || boot?.me?.taxId || '');
    setInstaPayHandle(s?.instaPayHandle || boot?.me?.instaPayHandle || '');
    void load2faStatus();
  }, [boot?.settings, boot?.me, load2faStatus]);

  const contactChanged =
    !isDemo &&
    (storeEmail.trim().toLowerCase() !== origEmail.trim().toLowerCase() ||
      storePhone.trim() !== origPhone.trim());

  async function saveProfile(e: React.FormEvent) {
    e.preventDefault();
    setNotice('');
    setError('');
    setBusy('profile');
    try {
      await api.put('/api/settings', {
        storeName: storeName.trim(),
        storeEmail: storeEmail.trim(),
        storePhone: storePhone.trim(),
        taxId: taxId.trim(),
        instaPayHandle: instaPayHandle.trim(),
        ...(contactChanged && profileCurrentPw ? { currentPassword: profileCurrentPw } : {}),
        ...(contactChanged && profileTotp.trim() ? { totpCode: profileTotp.trim() } : {})
      });
      setProfileCurrentPw('');
      setProfileTotp('');
      setNotice('تم حفظ بيانات المتجر والرقم الضريبي بنجاح ✓');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر حفظ الإعدادات');
    } finally {
      setBusy('');
    }
  }

  async function setup2fa(e?: React.FormEvent) {
    if (e) e.preventDefault();
    setError('');
    setNotice('');
    setBusy('setup-2fa');
    try {
      const payload = boot?.me?.totpEnabled
        ? { password: reconfigPw, totpCode: reconfigCode.trim() }
        : {};
      const res = await api.post<{ secret?: string; qrSvg?: string }>('/api/account/2fa/setup', payload);
      setTotpSecret(res.secret || '');
      setTotpQrSvg(res.qrSvg || '');
      setReconfigPw('');
      setReconfigCode('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر بدء إعداد 2FA');
    } finally {
      setBusy('');
    }
  }

  async function enable2fa(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy('enable-2fa');
    try {
      const res = await api.post<{ recoveryCodes?: string[] }>('/api/account/2fa/enable', { code: totpCode.trim() });
      setTotpSecret('');
      setTotpQrSvg('');
      setTotpCode('');
      setRecoveryCodes(res.recoveryCodes || []);
      setNotice('تم تفعيل المصادقة الثنائية (2FA) بنجاح — احفظ أكواد الاسترداد الآن');
      await Promise.all([reload(), load2faStatus()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'الرمز غير صحيح');
    } finally {
      setBusy('');
    }
  }

  async function disable2fa(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy('disable-2fa');
    try {
      await api.post('/api/account/2fa/disable', { password: disablePw, code: disableCode.trim() });
      setDisablePw('');
      setDisableCode('');
      setRemainingRecovery(0);
      setNotice('تم تعطيل المصادقة الثنائية');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تعطيل 2FA');
    } finally {
      setBusy('');
    }
  }

  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy('password');
    try {
      await api.post('/api/account/password', {
        current: curPw,
        next: nextPw,
        ...(boot?.me?.totpEnabled ? { totpCode: pwTotp.trim() } : {})
      });
      setCurPw('');
      setNextPw('');
      setPwTotp('');
      setNotice('تم تغيير كلمة المرور وإنهاء جميع الجلسات الأخرى بنجاح ✓');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تغيير كلمة المرور');
    } finally {
      setBusy('');
    }
  }

  async function logoutAll() {
    setError('');
    setBusy('logout-all');
    try {
      await api.post('/api/auth/logout-all', {});
      router.replace('/login');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر إنهاء الجلسات');
      setBusy('');
    }
  }

  async function sendEmailVerify() {
    setError('');
    setNotice('');
    setBusy('send-email');
    try {
      await api.post('/api/account/verify-email/send', {});
      setNotice('تم إرسال رمز تأكيد البريد الإلكتروني بنجاح');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر إرسال رمز البريد');
    } finally {
      setBusy('');
    }
  }

  async function confirmEmailVerify(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy('confirm-email');
    try {
      await api.post('/api/account/verify-email/confirm', { token: emailToken.trim() });
      setEmailToken('');
      setNotice('تم توثيق البريد الإلكتروني بنجاح ✓');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'الرمز غير صالح');
    } finally {
      setBusy('');
    }
  }

  async function sendPhoneOtp() {
    setError('');
    setNotice('');
    setBusy('send-phone');
    try {
      await api.post('/api/account/verify-phone/send', {});
      setNotice('تم إرسال رمز SMS OTP إلى رقم موبايلك');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر إرسال رسالة SMS');
    } finally {
      setBusy('');
    }
  }

  async function confirmPhoneOtp(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy('confirm-phone');
    try {
      await api.post('/api/account/verify-phone/confirm', { code: phoneOtp.trim() });
      setPhoneOtp('');
      setNotice('تم توثيق رقم الموبايل بنجاح ✓');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'رمز OTP غير صحيح');
    } finally {
      setBusy('');
    }
  }

  async function handleExportZip() {
    setError('');
    setBusy('export-zip');
    try {
      await downloadAuthedFile('/api/account/export', 'orderflow-account-export.zip');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر تنزيل أرشيف البيانات');
    } finally {
      setBusy('');
    }
  }

  async function executeSeedDelete() {
    setConfirmSeedDelete(false);
    setError('');
    setNotice('');
    setBusy('seed-delete');
    try {
      const res = await api.del<{ deletedOrders?: number; deletedProducts?: number }>('/api/account/seed-data');
      setNotice(`تم حذف البيانات التجريبية (${res.deletedProducts ?? 0} منتج و ${res.deletedOrders ?? 0} طلب) مع الإبقاء على بياناتك الحقيقية.`);
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر حذف البيانات التجريبية');
    } finally {
      setBusy('');
    }
  }

  async function executeDemoReset() {
    setConfirmDemoReset(false);
    setError('');
    setNotice('');
    setBusy('demo-reset');
    try {
      await api.post('/api/demo/reset', {});
      setNotice('تمت إعادة ضبط المتجر التجريبي إلى البيانات الافتراضية بنجاح ✓');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر إعادة ضبط الحساب التجريبي');
    } finally {
      setBusy('');
    }
  }

  async function requestDeletion(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy('req-delete');
    try {
      await api.post('/api/account/delete', {
        password: deletePw,
        ...(delete2fa.trim() ? { code: delete2fa.trim() } : {})
      });
      setDeletePw('');
      setDelete2fa('');
      setNotice('تم جدولة حذف الحساب بعد 14 يومًا وفق قانون حماية البيانات 151/2020. يمكنك الإلغاء قبل انتهاء المهلة.');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر جدولة حذف الحساب');
    } finally {
      setBusy('');
    }
  }

  async function cancelDeletion() {
    setError('');
    setNotice('');
    setBusy('cancel-delete');
    try {
      await api.post('/api/account/delete/cancel', {});
      setNotice('تم إلغاء طلب حذف الحساب بنجاح ✓');
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'تعذر إلغاء طلب الحذف');
    } finally {
      setBusy('');
    }
  }

  const qrUri = totpQrSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(totpQrSvg)}` : '';
  const isStaff = boot?.me?.role === 'owner' || boot?.me?.role === 'moderator';
  const deletionRequestedAt = boot?.me?.deletionRequestedAt || boot?.settings?.deletionRequestedAt;

  return (
    <AppShell
      title="إعدادات المتجر والأمان والخصوصية"
      subtitle="البيانات الضريبية، 2FA، التوثيق، وقانون حماية البيانات ١٥١/٢٠٢٠"
      user={boot?.me}
      error={bootError}
      onRetry={() => void reload()}
    >
      {notice && <p role="status" className="mb-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 p-3 text-sm font-bold text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="mb-4 rounded-xl bg-rose-50 dark:bg-rose-950/30 p-3 text-sm font-bold text-[var(--danger)]">{error}</p>}

      <div className="of-card p-4 mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="font-bold text-sm">🔔 تفضيلات الإشعارات والتنبيهات</div>
          <p className="text-xs text-[var(--muted)]">تحكم في تنبيهات الطلبات الجديدة، انخفاض المخزون، المرتجعات والتسويات.</p>
        </div>
        <Link href="/dashboard/notifications" className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold hover:bg-[var(--surface-alt)]">
          إدارة الإشعارات ◂
        </Link>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form onSubmit={saveProfile} className="of-card p-6 space-y-4">
          <h2 className="font-extrabold text-base">بيانات المتجر والفوترة</h2>
          <div className="space-y-1">
            <label htmlFor="set-store-name" className="text-xs font-bold block">اسم المتجر</label>
            <input id="set-store-name" className="of-input" value={storeName} onChange={(e) => setStoreName(e.target.value)} required />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="set-store-email" className="text-xs font-bold block">البريد الإلكتروني</label>
              <input id="set-store-email" type="email" className="of-input" dir="ltr" value={storeEmail} onChange={(e) => setStoreEmail(e.target.value)} />
            </div>
            <div className="space-y-1">
              <label htmlFor="set-store-phone" className="text-xs font-bold block">رقم الموبايل</label>
              <input id="set-store-phone" className="of-input" dir="ltr" value={storePhone} onChange={(e) => setStorePhone(e.target.value)} />
            </div>
          </div>
          {contactChanged && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-50/50 dark:bg-amber-950/20 p-3 space-y-2">
              <div className="text-xs font-bold text-amber-800 dark:text-amber-200">
                تأكيد الهوية مطلوب عند تعديل البريد الإلكتروني أو رقم الموبايل:
              </div>
              <input
                aria-label="كلمة المرور الحالية لتأكيد تغيير التواصل"
                type="password"
                dir="ltr"
                className="of-input"
                placeholder="كلمة المرور الحالية"
                value={profileCurrentPw}
                onChange={(e) => setProfileCurrentPw(e.target.value)}
                required
              />
              {boot?.me?.totpEnabled && (
                <input
                  aria-label="رمز المصادقة الثنائية لتأكيد تغيير التواصل"
                  dir="ltr"
                  className="of-input font-mono-num"
                  maxLength={6}
                  placeholder="رمز المصادقة الثنائية 2FA (6 أرقام)"
                  value={profileTotp}
                  onChange={(e) => setProfileTotp(e.target.value)}
                  required
                />
              )}
            </div>
          )}
          <div className="space-y-1">
            <label htmlFor="set-tax-id" className="text-xs font-bold block">الرقم الضريبي (مشفّر AES-256-GCM مع فهرس بحث آمن)</label>
            <input id="set-tax-id" className="of-input" dir="ltr" value={taxId} onChange={(e) => setTaxId(e.target.value)} placeholder="412-890-115" />
          </div>
          <div className="space-y-1">
            <label htmlFor="set-instapay" className="text-xs font-bold block">عنوان InstaPay</label>
            <input id="set-instapay" className="of-input" dir="ltr" value={instaPayHandle} onChange={(e) => setInstaPayHandle(e.target.value)} placeholder="store@instapay" />
          </div>
          <button type="submit" disabled={busy === 'profile'} className="rounded-xl bg-[#0C5CA4] px-6 py-2.5 text-sm font-bold text-white disabled:opacity-60">
            {busy === 'profile' ? 'جارٍ الحفظ...' : 'حفظ التغييرات'}
          </button>
        </form>

        <section className="of-card p-6 space-y-4">
          <h2 className="font-extrabold text-base">المصادقة الثنائية (2FA / TOTP)</h2>
          <div className="text-xs text-[var(--muted)] flex flex-wrap items-center gap-3">
            <span>الحالة الحالية: <strong>{boot?.me?.totpEnabled ? 'مفعّلة ✓' : 'غير مفعّلة'}</strong></span>
            {boot?.me?.totpEnabled && remainingRecovery !== null && (
              <span className={`rounded-lg px-2 py-0.5 font-bold font-mono-num ${remainingRecovery <= 2 ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' : 'bg-[var(--surface-alt)] text-[var(--ink)]'}`}>
                أكواد الاسترداد المتبقية: {fmtNum(remainingRecovery)}
              </span>
            )}
          </div>
          {!boot?.me?.totpEnabled && !totpSecret && (
            <button type="button" disabled={busy === 'setup-2fa'} onClick={() => void setup2fa()} className="rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white disabled:opacity-60">
              {busy === 'setup-2fa' ? 'جارٍ التجهيز...' : 'إعداد المصادقة الثنائية الآن'}
            </button>
          )}
          {totpSecret && (
            <form onSubmit={enable2fa} className="space-y-3">
              {qrUri && (
                <div className="flex justify-center">
                  <img src={qrUri} alt="رمز QR للمصادقة الثنائية" className="h-44 w-44 rounded-xl border border-[var(--border)] bg-white p-2" />
                </div>
              )}
              <div className="rounded-xl bg-[var(--surface-alt)] p-3 text-xs font-mono-num text-center select-all" dir="ltr">
                {totpSecret}
              </div>
              <div>
                <label htmlFor="set-totp-code" className="text-xs font-bold block mb-1">رمز التحقق (6 أرقام)</label>
                <input
                  id="set-totp-code"
                  className="of-input font-mono-num text-center tracking-widest"
                  dir="ltr"
                  maxLength={6}
                  placeholder="123456"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  required
                />
              </div>
              <button type="submit" disabled={busy === 'enable-2fa'} className="rounded-xl bg-emerald-600 px-5 py-2.5 text-xs font-bold text-white disabled:opacity-60">
                {busy === 'enable-2fa' ? 'جارٍ التفعيل...' : 'تأكيد التفعيل'}
              </button>
            </form>
          )}
          {recoveryCodes.length > 0 && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 p-4 space-y-2">
              <div className="text-xs font-bold text-amber-900 dark:text-amber-200">أكواد الاسترداد (احفظها الآن — تُعرض مرة واحدة فقط):</div>
              <div className="grid grid-cols-2 gap-1.5 font-mono-num text-xs text-center" dir="ltr">
                {recoveryCodes.map((rc) => (
                  <div key={rc} className="rounded bg-[var(--surface)] py-1 font-bold">{rc}</div>
                ))}
              </div>
            </div>
          )}
          {boot?.me?.totpEnabled && !totpSecret && (
            <form onSubmit={(e) => void setup2fa(e)} className="space-y-2 pt-2 border-t border-[var(--border)]">
              <div className="text-xs font-bold text-[var(--muted)]">تدوير مفتاح 2FA (يتطلب كلمة المرور والرمز الحالي)</div>
              <input aria-label="كلمة المرور لتدوير مفتاح 2FA" type="password" dir="ltr" className="of-input" placeholder="كلمة المرور الحالية" value={reconfigPw} onChange={(e) => setReconfigPw(e.target.value)} required />
              <input aria-label="رمز 2FA الحالي لتدوير المفتاح" dir="ltr" className="of-input font-mono-num" maxLength={6} placeholder="رمز 2FA الحالي" value={reconfigCode} onChange={(e) => setReconfigCode(e.target.value)} required />
              <button type="submit" disabled={busy === 'setup-2fa'} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold disabled:opacity-60">
                {busy === 'setup-2fa' ? 'جارٍ الإنشاء...' : 'إنشاء مفتاح 2FA جديد'}
              </button>
            </form>
          )}
          {boot?.me?.totpEnabled && !isStaff && (
            <form onSubmit={disable2fa} className="space-y-2 pt-2 border-t border-[var(--border)]">
              <div className="text-xs font-bold text-[var(--muted)]">تعطيل المصادقة الثنائية</div>
              <input aria-label="كلمة المرور لتعطيل 2FA" type="password" dir="ltr" className="of-input" placeholder="كلمة المرور الحالية" value={disablePw} onChange={(e) => setDisablePw(e.target.value)} required />
              <input aria-label="رمز 2FA أو كود استرداد لتعطيل المصادقة" dir="ltr" className="of-input font-mono-num" placeholder="رمز 2FA أو كود استرداد" value={disableCode} onChange={(e) => setDisableCode(e.target.value)} required />
              <button type="submit" disabled={busy === 'disable-2fa'} className="rounded-xl border border-rose-500/40 px-4 py-2 text-xs font-bold text-rose-600 disabled:opacity-60">
                {busy === 'disable-2fa' ? 'جارٍ التعطيل...' : 'تعطيل 2FA'}
              </button>
            </form>
          )}
        </section>

        <section className="of-card p-6 space-y-4">
          <h2 className="font-extrabold text-base">كلمة المرور وإدارة الجلسات</h2>
          <form onSubmit={changePassword} className="space-y-3">
            <div>
              <label htmlFor="set-cur-pw" className="text-xs font-bold block mb-1">كلمة المرور الحالية</label>
              <input id="set-cur-pw" type="password" dir="ltr" className="of-input" value={curPw} onChange={(e) => setCurPw(e.target.value)} required />
            </div>
            <div>
              <label htmlFor="set-next-pw" className="text-xs font-bold block mb-1">كلمة المرور الجديدة (8 أحرف فأكثر)</label>
              <input id="set-next-pw" type="password" dir="ltr" minLength={8} className="of-input" value={nextPw} onChange={(e) => setNextPw(e.target.value)} required />
            </div>
            {boot?.me?.totpEnabled && (
              <div>
                <label htmlFor="set-pw-totp" className="text-xs font-bold block mb-1">رمز المصادقة الثنائية 2FA</label>
                <input id="set-pw-totp" dir="ltr" className="of-input font-mono-num" maxLength={6} value={pwTotp} onChange={(e) => setPwTotp(e.target.value)} required />
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={busy === 'password'} className="rounded-xl bg-[#0C5CA4] px-5 py-2.5 text-xs font-bold text-white disabled:opacity-60">
                {busy === 'password' ? 'جارٍ التحديث...' : 'تحديث كلمة المرور'}
              </button>
              <button type="button" disabled={busy === 'logout-all'} onClick={() => void logoutAll()} className="rounded-xl border border-rose-500/40 px-4 py-2.5 text-xs font-bold text-rose-600 disabled:opacity-60">
                {busy === 'logout-all' ? 'جارٍ الإنهاء...' : 'إنهاء جميع الجلسات على كل الأجهزة'}
              </button>
            </div>
          </form>
        </section>

        <section className="of-card p-6 space-y-4">
          <h2 className="font-extrabold text-base">توثيق البريد الإلكتروني ورقم الموبايل</h2>
          <div className="space-y-2 pb-3 border-b border-[var(--border)]">
            <div className="flex items-center justify-between text-xs">
              <span>البريد الإلكتروني: <strong dir="ltr">{boot?.me?.email || storeEmail || 'غير مضاف'}</strong></span>
              <span className={boot?.me?.emailVerified ? 'text-emerald-600 font-bold' : 'text-amber-600 font-bold'}>
                {boot?.me?.emailVerified ? 'موثّق ✓' : 'غير موثّق'}
              </span>
            </div>
            {!boot?.me?.emailVerified && (
              <div className="space-y-2">
                <button type="button" disabled={busy === 'send-email'} onClick={() => void sendEmailVerify()} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold disabled:opacity-60">
                  {busy === 'send-email' ? 'جارٍ الإرسال...' : 'إرسال رمز التأكيد للبريد'}
                </button>
                <form onSubmit={confirmEmailVerify} className="flex gap-2">
                  <input aria-label="رمز تأكيد البريد الإلكتروني" className="of-input" placeholder="أدخل رمز التأكيد المرسل لبريدك" value={emailToken} onChange={(e) => setEmailToken(e.target.value)} required />
                  <button type="submit" disabled={busy === 'confirm-email'} className="rounded-xl bg-[#0C5CA4] px-4 text-xs font-bold text-white shrink-0 disabled:opacity-60">
                    {busy === 'confirm-email' ? '...' : 'تأكيد'}
                  </button>
                </form>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span>الموبايل: <strong dir="ltr">{(boot?.me?.phone && !boot.me.phone.startsWith('demo-') ? boot.me.phone : storePhone) || 'غير مضاف'}</strong></span>
              <span className={boot?.me?.phoneVerified ? 'text-emerald-600 font-bold' : 'text-amber-600 font-bold'}>
                {boot?.me?.phoneVerified ? 'موثّق ✓' : 'غير موثّق'}
              </span>
            </div>
            {!boot?.me?.phoneVerified && (
              <div className="space-y-2">
                <button type="button" disabled={busy === 'send-phone'} onClick={() => void sendPhoneOtp()} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-bold disabled:opacity-60">
                  {busy === 'send-phone' ? 'جارٍ الإرسال...' : 'إرسال رمز SMS OTP'}
                </button>
                <form onSubmit={confirmPhoneOtp} className="flex gap-2">
                  <input aria-label="رمز تأكيد الموبايل SMS OTP" className="of-input font-mono-num" maxLength={6} placeholder="أدخل رمز SMS المكوّن من 6 أرقام" value={phoneOtp} onChange={(e) => setPhoneOtp(e.target.value)} required />
                  <button type="submit" disabled={busy === 'confirm-phone'} className="rounded-xl bg-[#0C5CA4] px-4 text-xs font-bold text-white shrink-0 disabled:opacity-60">
                    {busy === 'confirm-phone' ? '...' : 'تأكيد'}
                  </button>
                </form>
              </div>
            )}
          </div>
        </section>

        <section className="of-card p-6 space-y-4 lg:col-span-2">
          <h2 className="font-extrabold text-base">الخصوصية وحقوق البيانات (القانون المصري ١٥١/٢٠٢٠)</h2>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              disabled={busy === 'export-zip'}
              onClick={() => void handleExportZip()}
              className="rounded-xl border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2.5 text-xs font-bold hover:opacity-90 disabled:opacity-60"
            >
              {busy === 'export-zip' ? 'جارٍ التجهيز...' : '📦 تنزيل أرشيف بياناتي الكامل (ZIP)'}
            </button>
            <button
              type="button"
              disabled={busy === 'seed-delete'}
              onClick={() => setConfirmSeedDelete(true)}
              className="rounded-xl border border-[var(--border)] px-4 py-2.5 text-xs font-bold hover:bg-[var(--surface-alt)] disabled:opacity-60"
            >
              🧹 حذف البيانات التجريبية الافتراضية فقط
            </button>
            {isDemo && (
              <button
                type="button"
                disabled={busy === 'demo-reset'}
                onClick={() => setConfirmDemoReset(true)}
                className="rounded-xl border border-amber-500/40 bg-amber-50/60 dark:bg-amber-950/30 px-4 py-2.5 text-xs font-bold text-amber-800 dark:text-amber-200 disabled:opacity-60"
              >
                {busy === 'demo-reset' ? 'جارٍ إعادة الضبط...' : '🔄 إعادة ضبط الحساب التجريبي'}
              </button>
            )}
          </div>

          {!isStaff && !isDemo && (
            <div className="pt-4 border-t border-[var(--border)] space-y-3">
              {deletionRequestedAt ? (
                <div className="rounded-xl bg-rose-50 dark:bg-rose-950/30 p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs font-bold text-rose-800 dark:text-rose-200">
                    تم تقديم طلب حذف الحساب في {fmtDate(deletionRequestedAt)} (يُنفّذ بعد 14 يومًا مع أرشفة الإيصالات الضريبية مجهولة الهوية).
                  </div>
                  <button type="button" disabled={busy === 'cancel-delete'} onClick={() => void cancelDeletion()} className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white disabled:opacity-60">
                    {busy === 'cancel-delete' ? 'جارٍ الإلغاء...' : 'إلغاء طلب الحذف'}
                  </button>
                </div>
              ) : (
                <form onSubmit={requestDeletion} className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                  <div>
                    <label htmlFor="set-delete-pw" className="text-xs font-bold block mb-1">كلمة المرور لجدولة حذف الحساب (14 يومًا)</label>
                    <input id="set-delete-pw" type="password" dir="ltr" className="of-input" value={deletePw} onChange={(e) => setDeletePw(e.target.value)} required />
                  </div>
                  {boot?.me?.totpEnabled && (
                    <div>
                      <label htmlFor="set-delete-2fa" className="text-xs font-bold block mb-1">رمز المصادقة الثنائية 2FA</label>
                      <input id="set-delete-2fa" dir="ltr" className="of-input font-mono-num" value={delete2fa} onChange={(e) => setDelete2fa(e.target.value)} required />
                    </div>
                  )}
                  <button type="submit" disabled={busy === 'req-delete'} className="rounded-xl bg-rose-600 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-60">
                    {busy === 'req-delete' ? 'جارٍ الجدولة...' : 'جدولة حذف الحساب نهائيًا'}
                  </button>
                </form>
              )}
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={confirmDemoReset}
        title="إعادة ضبط الحساب التجريبي"
        description="سيتم مسح تعديلاتك الحالية في المتجر التجريبي وإعادة تحميل المنتجات والطلبات الافتراضية من جديد."
        confirmLabel="نعم، إعادة الضبط"
        cancelLabel="إلغاء"
        destructive
        onConfirm={() => void executeDemoReset()}
        onCancel={() => setConfirmDemoReset(false)}
      />

      <ConfirmDialog
        open={confirmSeedDelete}
        title="حذف البيانات التجريبية الافتراضية"
        description="سيتم حذف المنتجات والطلبات الافتراضية الأولية فقط مع الإبقاء على جميع بياناتك الحقيقية."
        confirmLabel="تأكيد الحذف"
        cancelLabel="إلغاء"
        destructive
        onConfirm={() => void executeSeedDelete()}
        onCancel={() => setConfirmSeedDelete(false)}
      />
    </AppShell>
  );
}
