'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { useTheme } from '@/components/ThemeProvider';
import { TurnstileWidget } from '@/components/TurnstileWidget';
import { OrderFlowLogo } from '@/components/OrderFlowLogo';
import { ModalDialog } from '@/components/ConfirmDialog';

const FEATURES = [
  { icon: '📦', title: 'مخزون موحّد لحظي', desc: 'مزامنة تلقائية للكميات والأسعار عبر أمازون مصر ونون وجوميا وترينديول وكنز بدون بيع على المكشوف.' },
  { icon: '💰', title: 'تحصيلات COD والأرباح', desc: 'حاسبة أرباح مصرية دقيقة بعمولات المنصات والشحن والمرتجعات مع تسوية بوسطة وأرامكس ومايلرز.' },
  { icon: '✨', title: 'استوديو ذكاء اصطناعي', desc: 'توليد وصف A+ وSEO، رادار تسعير، مستشار نمو، ورسائل واتساب ذكية للعملاء.' },
  { icon: '🛡️', title: 'حماية وأمان متكامل', desc: 'جلسات مشفّرة عبر HttpOnly Cookies ومصادقة ثنائية 2FA وصلاحيات دقيقة للمالك والمشرفين.' }
];

const MARKETPLACES = [
  { name: 'أمازون مصر', api: 'Amazon SP-API', desc: 'سحب الطلبات، ربط OAuth بنقرة، تسويات مالية ودفع فوري للمخزون.' },
  { name: 'نون', api: 'Noon Partners API', desc: 'مزامنة موحّدة لمنتجات وطلبات نون مصر والخليج وتحديث الكميات.' },
  { name: 'جوميا', api: 'Jumia Vendor Center', desc: 'إدارة الكتالوج والطلبات اليومية وتقليل إلغاءات نفاد المخزون.' },
  { name: 'ترينديول', api: 'Trendyol Supplier v2', desc: 'ربط مباشر للمورّدين مع توحيد SKU وتتبّع الشحنات والمرتجعات.' },
  { name: 'كنز', api: 'Kenzz Partner API', desc: 'تحديث آلي للأرصدة وحساب صافي الربح ومعدل مرتجعات COD.' }
];

const PRICING_PREVIEW = [
  {
    id: 'free',
    name: 'باقة البداية',
    price: 'مجانًا',
    period: 'للتجربة والبدء السريع',
    highlight: false,
    points: ['حتى ٥٠ منتج', 'ربط سوقين إلكترونيين', '١٥ طلب ذكاء اصطناعي يوميًا', 'فواتير QR وبوالص شحن AWB']
  },
  {
    id: 'pro',
    name: 'باقة التاجر المحترف',
    price: '1,000 ج.م',
    period: 'شهريًا · أو 10,000 ج.م سنويًا',
    highlight: true,
    points: ['حتى 1,500 منتج', 'ربط جميع الأسواق الـ ٥', '200 طلب ذكاء اصطناعي يوميًا', 'تقرير الربحية FIFO وP&L واستوديو الصور']
  },
  {
    id: 'business',
    name: 'باقة الشركات والمخازن الكبرى',
    price: '3,000 ج.م',
    period: 'شهريًا · أو 30,000 ج.م سنويًا',
    highlight: false,
    points: ['منتجات غير محدودة', 'ربط جميع الأسواق الـ ٥', '1,000 طلب ذكاء اصطناعي يوميًا', 'أولوية دعم ومزامنة لحظية مكثّفة']
  }
];

const FAQS = [
  {
    q: 'كيف يمنع OrderFlow البيع على المكشوف (Overselling)؟',
    a: 'عند تسجيل أو استيراد طلب من أي منصة (مثل أمازون مصر أو نون)، يُخصم الرصيد تلقائيًا من المخزون الموحّد ويُجدول دفع الكمية المحدّثة عبر طابور مزامنة المخزون لباقي المنصات مع دعم مخزون الأمان لكل منتج.'
  },
  {
    q: 'هل تحفظ المنصة بيانات بطاقات الدفع أو مفاتيح API كنص صريح؟',
    a: 'لا مطلقًا. تُشفّر جميع مفاتيح الربط والبيانات الشخصية الحساسة بتشفير AES-256-GCM، وتُعالج المدفوعات عبر بوابة الدفع المعتمدة دون تخزين بيانات البطاقات.'
  },
  {
    q: 'هل يمكنني تجربة لوحة التحكم قبل ربط متجري الحقيقي؟',
    a: 'نعم، اضغط على زر «جرّب لوحة التحكم فورًا» لإنشاء متجر تجريبي معزول ببيانات مصرية جاهزة، ويمكنك استكشاف كل الأدوات أو إعادة ضبط البيانات في أي وقت.'
  },
  {
    q: 'ما هي سياسة الاسترداد وتصدير البيانات؟',
    a: 'نوفر ضمان استرداد خلال ١٤ يومًا لأول اشتراك مدفوع (يُرد خلال ٥–١٤ يوم عمل)، ويمكنك تصدير نسخة كاملة من بيانات متجرك بصيغة ZIP في أي وقت وفق القانون المصري ١٥١/٢٠٢٠.'
  }
];

interface AuthConfig {
  turnstileEnabled?: boolean;
  turnstileSiteKey?: string;
}

export default function LandingPage() {
  const router = useRouter();
  const { theme, toggle } = useTheme();
  const [loadingDemo, setLoadingDemo] = useState(false);
  const [error, setError] = useState('');
  const [turnstileSiteKey, setTurnstileSiteKey] = useState('');
  const [demoCaptchaToken, setDemoCaptchaToken] = useState('');

  const [consultOpen, setConsultOpen] = useState(false);
  const [consultForm, setConsultForm] = useState({
    name: '',
    phone: '',
    storeName: '',
    monthlyOrders: '١٠٠ - ٥٠٠ طلب',
    platforms: 'أمازون مصر · نون · جوميا',
    notes: ''
  });
  const [consultToken, setConsultToken] = useState('');
  const [consultSubmitting, setConsultSubmitting] = useState(false);
  const [consultError, setConsultError] = useState('');
  const [consultRef, setConsultRef] = useState('');

  useEffect(() => {
    api.get<AuthConfig>('/api/auth/config')
      .then((cfg) => {
        if (cfg.turnstileEnabled && cfg.turnstileSiteKey) {
          setTurnstileSiteKey(cfg.turnstileSiteKey);
        }
      })
      .catch(() => {});
  }, []);

  async function startDemo() {
    if (turnstileSiteKey && !demoCaptchaToken) {
      setError('يرجى إكمال التحقق الأمني قبل تشغيل الحساب التجريبي');
      return;
    }
    setLoadingDemo(true);
    setError('');
    try {
      await api.post('/api/auth/demo', demoCaptchaToken ? { turnstileToken: demoCaptchaToken } : {});
      router.push('/dashboard');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر تشغيل الحساب التجريبي');
    } finally {
      setLoadingDemo(false);
    }
  }

  async function submitConsultation(e: React.FormEvent) {
    e.preventDefault();
    if (turnstileSiteKey && !consultToken) {
      setConsultError('يرجى إكمال التحقق الأمني أولًا');
      return;
    }
    setConsultSubmitting(true);
    setConsultError('');
    try {
      const res = await api.post<{ ok?: boolean; request?: { ref_code?: string } }>('/api/consultations', {
        ...consultForm,
        ...(consultToken ? { turnstileToken: consultToken } : {})
      });
      setConsultRef(res.request?.ref_code || 'OF-CON');
      setConsultForm({
        name: '',
        phone: '',
        storeName: '',
        monthlyOrders: '١٠٠ - ٥٠٠ طلب',
        platforms: 'أمازون مصر · نون · جوميا',
        notes: ''
      });
    } catch (err) {
      setConsultError(err instanceof ApiError ? err.message : 'تعذر حجز الاستشارة حاليًا');
    } finally {
      setConsultSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)] flex flex-col">
      <header className="border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 lg:px-8 h-16 flex items-center justify-between gap-4">
          <Link href="/" className="inline-flex items-center">
            <OrderFlowLogo size={38} wordmarkClassName="text-xl" />
          </Link>
          <div className="flex items-center gap-2">
            <a href="#pricing" className="hidden md:inline-block px-3 py-2 text-xs font-bold text-[var(--muted)] hover:text-[var(--ink)]">
              الباقات
            </a>
            <Link href="/about" className="hidden sm:inline-block px-3 py-2 text-xs font-bold text-[var(--muted)] hover:text-[var(--ink)]">
              عن المنصة
            </Link>
            <Link href="/contact" className="hidden sm:inline-block px-3 py-2 text-xs font-bold text-[var(--muted)] hover:text-[var(--ink)]">
              تواصل معنا
            </Link>
            <button
              type="button"
              onClick={toggle}
              aria-label="تبديل المظهر"
              className="rounded-xl border border-[var(--border)] px-3 py-2 text-xs font-bold hover:bg-[var(--surface-alt)]"
            >
              {theme === 'dark' ? '☀️ نهاري' : '🌙 ليلي'}
            </button>
            <Link href="/login" className="rounded-xl border border-[var(--border)] px-4 py-2 text-sm font-bold">
              تسجيل الدخول
            </Link>
            <Link href="/register" className="rounded-xl bg-[#0C5CA4] px-4 py-2 text-sm font-bold text-white">
              ابدأ مجانًا
            </Link>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl mx-auto px-4 lg:px-8 py-16 lg:py-24 w-full space-y-20">
        <section className="max-w-3xl space-y-6">
          <p className="text-sm font-bold text-[var(--primary)]">منصة التجارة متعددة القنوات في مصر · بالجنيه المصري</p>
          <h1 className="text-4xl lg:text-6xl font-extrabold leading-tight">
            أدِر كل متاجرك من شاشة واحدة وزوّد صافي أرباحك
          </h1>
          <p className="text-lg text-[var(--muted)] leading-relaxed">
            مخزون موحّد، إصدار بوالص شحن، مطابقة تحصيلات الدفع عند الاستلام (COD)، فواتير بـ QR، واستوديو ذكاء اصطناعي — بتجربة ويب سريعة وتثبيت PWA.
          </p>
          {turnstileSiteKey && (
            <div className="max-w-sm">
              <TurnstileWidget siteKey={turnstileSiteKey} onToken={setDemoCaptchaToken} />
            </div>
          )}
          {error && <p role="alert" className="text-sm font-bold text-[var(--danger)]">{error}</p>}
          <div className="flex flex-wrap gap-3 pt-2">
            <button
              type="button"
              onClick={startDemo}
              disabled={loadingDemo}
              className="rounded-xl bg-[#0C5CA4] hover:bg-[#094a85] px-6 py-3.5 text-sm font-bold text-white transition-colors disabled:opacity-60"
            >
              {loadingDemo ? 'جارٍ تجهيز المتجر التجريبي...' : 'جرّب لوحة التحكم فورًا (حساب تجريبي)'}
            </button>
            <Link
              href="/register"
              className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-6 py-3.5 text-sm font-bold"
            >
              إنشاء حساب تاجر جديد
            </Link>
            <button
              type="button"
              onClick={() => { setConsultOpen(true); setConsultRef(''); setConsultError(''); }}
              className="rounded-xl border border-[#0C5CA4]/40 bg-[#0C5CA4]/5 px-6 py-3.5 text-sm font-bold text-[var(--primary)]"
            >
              حجز استشارة نمو مجانية
            </button>
          </div>
        </section>

        <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
          {FEATURES.map((f) => (
            <article key={f.title} className="of-card p-6 space-y-3">
              <div className="text-2xl" aria-hidden="true">{f.icon}</div>
              <h2 className="text-lg font-extrabold">{f.title}</h2>
              <p className="text-sm text-[var(--muted)] leading-relaxed">{f.desc}</p>
            </article>
          ))}
        </section>

        <section aria-labelledby="marketplaces-heading" className="space-y-6">
          <div className="space-y-1">
            <p className="text-xs font-bold text-[var(--primary)]">التكاملات المدعومة</p>
            <h2 id="marketplaces-heading" className="text-2xl lg:text-3xl font-extrabold">
              اربط أكبر ٥ منصات تجارة إلكترونية في مصر
            </h2>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            {MARKETPLACES.map((m) => (
              <article key={m.name} className="of-card p-5 space-y-2">
                <div className="font-extrabold text-base">{m.name}</div>
                <div className="text-[11px] font-mono-num font-bold text-[var(--primary)]" dir="ltr">{m.api}</div>
                <p className="text-xs text-[var(--muted)] leading-relaxed">{m.desc}</p>
              </article>
            ))}
          </div>
        </section>

        <section id="pricing" aria-labelledby="pricing-heading" className="space-y-6">
          <div className="space-y-1">
            <p className="text-xs font-bold text-[var(--primary)]">أسعار شفافة بالجنيه المصري</p>
            <h2 id="pricing-heading" className="text-2xl lg:text-3xl font-extrabold">
              اختر الباقة المناسبة لحجم متجرك
            </h2>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            {PRICING_PREVIEW.map((plan) => (
              <article
                key={plan.id}
                className={`of-card p-6 flex flex-col justify-between gap-5 ${
                  plan.highlight ? 'border-2 border-[#0C5CA4] shadow-lg' : ''
                }`}
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-lg font-extrabold">{plan.name}</h3>
                    {plan.highlight && (
                      <span className="rounded-full bg-[#0C5CA4]/10 px-2.5 py-0.5 text-[11px] font-bold text-[var(--primary)]">
                        الأكثر اختيارًا
                      </span>
                    )}
                  </div>
                  <div>
                    <div className="text-3xl font-extrabold font-mono-num">{plan.price}</div>
                    <p className="text-xs text-[var(--muted)] mt-1">{plan.period}</p>
                  </div>
                  <ul className="space-y-2 text-xs text-[var(--ink)] pt-2 border-t border-[var(--border)]">
                    {plan.points.map((pt) => (
                      <li key={pt} className="flex items-center gap-2">
                        <span className="text-emerald-600 font-bold" aria-hidden="true">✓</span>
                        <span>{pt}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <Link
                  href="/register"
                  className={`block text-center rounded-xl py-2.5 text-xs font-bold ${
                    plan.highlight
                      ? 'bg-[#0C5CA4] hover:bg-[#094a85] text-white'
                      : 'border border-[var(--border)] hover:bg-[var(--surface-alt)]'
                  }`}
                >
                  {plan.id === 'free' ? 'ابدأ مجانًا الآن' : `اختر ${plan.name}`}
                </Link>
              </article>
            ))}
          </div>
        </section>

        <section aria-labelledby="faq-heading" className="max-w-3xl space-y-4">
          <h2 id="faq-heading" className="text-2xl font-extrabold">الأسئلة الشائعة</h2>
          <div className="space-y-2.5">
            {FAQS.map((item) => (
              <details key={item.q} name="orderflow-faq" className="of-card px-5 py-4 group">
                <summary className="cursor-pointer list-none flex items-center justify-between gap-3 text-sm font-extrabold">
                  <span>{item.q}</span>
                  <span className="text-[var(--muted)] transition-transform group-open:rotate-180" aria-hidden="true">▾</span>
                </summary>
                <p className="mt-3 pt-3 border-t border-[var(--border)] text-xs text-[var(--muted)] leading-relaxed">
                  {item.a}
                </p>
              </details>
            ))}
          </div>
        </section>
      </main>

      <footer className="border-t border-[var(--border)] bg-[var(--surface)] py-8">
        <div className="max-w-7xl mx-auto px-4 lg:px-8 flex flex-wrap items-center justify-between gap-4 text-xs text-[var(--muted)]">
          <div>© {new Date().getFullYear()} OrderFlow — منصة التجارة متعددة القنوات في مصر</div>
          <nav className="flex flex-wrap gap-4 font-bold">
            <Link href="/about" className="hover:text-[var(--ink)]">عن المنصة</Link>
            <Link href="/contact" className="hover:text-[var(--ink)]">تواصل معنا</Link>
            <Link href="/terms" className="hover:text-[var(--ink)]">شروط الاستخدام</Link>
            <Link href="/privacy" className="hover:text-[var(--ink)]">سياسة الخصوصية</Link>
            <Link href="/refund" className="hover:text-[var(--ink)]">سياسة الاسترداد</Link>
          </nav>
        </div>
      </footer>

      <ModalDialog
        open={consultOpen}
        title="حجز استشارة نمو مجانية"
        onClose={() => setConsultOpen(false)}
      >
        {consultRef ? (
          <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 p-5 space-y-2 text-emerald-800 dark:text-emerald-200">
            <div className="font-extrabold">تم تسجيل طلب الاستشارة بنجاح ✓</div>
            <p className="text-sm">الرقم المرجعي: <strong className="font-mono-num">{consultRef}</strong>. سيتواصل معك خبير التجارة الإلكترونية خلال ٢٤ ساعة.</p>
            <button type="button" onClick={() => setConsultOpen(false)} className="rounded-lg bg-emerald-700 px-4 py-1.5 text-xs font-bold text-white">
              حسنًا
            </button>
          </div>
        ) : (
          <form onSubmit={submitConsultation} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="consult-name" className="text-xs font-bold block mb-1">الاسم الكامل</label>
                <input id="consult-name" className="of-input" value={consultForm.name} onChange={(e) => setConsultForm((p) => ({ ...p, name: e.target.value }))} required autoFocus />
              </div>
              <div>
                <label htmlFor="consult-phone" className="text-xs font-bold block mb-1">رقم الموبايل المصري</label>
                <input id="consult-phone" className="of-input" dir="ltr" placeholder="010xxxxxxxx" value={consultForm.phone} onChange={(e) => setConsultForm((p) => ({ ...p, phone: e.target.value }))} required />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="consult-store" className="text-xs font-bold block mb-1">اسم المتجر</label>
                <input id="consult-store" className="of-input" value={consultForm.storeName} onChange={(e) => setConsultForm((p) => ({ ...p, storeName: e.target.value }))} />
              </div>
              <div>
                <label htmlFor="consult-orders" className="text-xs font-bold block mb-1">حجم الطلبات الشهري</label>
                <select id="consult-orders" className="of-input" value={consultForm.monthlyOrders} onChange={(e) => setConsultForm((p) => ({ ...p, monthlyOrders: e.target.value }))}>
                  <option value="أقل من ١٠٠ طلب">أقل من ١٠٠ طلب</option>
                  <option value="١٠٠ - ٥٠٠ طلب">١٠٠ - ٥٠٠ طلب</option>
                  <option value="٥٠٠ - ٢٬٠٠٠ طلب">٥٠٠ - ٢٬٠٠٠ طلب</option>
                  <option value="أكثر من ٢٬٠٠٠ طلب">أكثر من ٢٬٠٠٠ طلب</option>
                </select>
              </div>
            </div>
            <div>
              <label htmlFor="consult-platforms" className="text-xs font-bold block mb-1">المنصات المستهدفة</label>
              <input id="consult-platforms" className="of-input" value={consultForm.platforms} onChange={(e) => setConsultForm((p) => ({ ...p, platforms: e.target.value }))} />
            </div>
            <div>
              <label htmlFor="consult-notes" className="text-xs font-bold block mb-1">ملاحظات إضافية</label>
              <textarea id="consult-notes" className="of-input min-h-[80px]" value={consultForm.notes} onChange={(e) => setConsultForm((p) => ({ ...p, notes: e.target.value }))} placeholder="اذكر التحدي الأساسي لديك في المخزون أو الشحن..." />
            </div>

            <TurnstileWidget siteKey={turnstileSiteKey} onToken={setConsultToken} />
            {consultError && <p role="alert" className="text-xs font-bold text-[var(--danger)]">{consultError}</p>}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setConsultOpen(false)} className="rounded-xl border border-[var(--border)] px-4 py-2 text-xs font-bold">
                إلغاء
              </button>
              <button type="submit" disabled={consultSubmitting} className="rounded-xl bg-[#0C5CA4] px-5 py-2 text-xs font-bold text-white disabled:opacity-60">
                {consultSubmitting ? 'جارٍ الإرسال...' : 'تأكيد الحجز'}
              </button>
            </div>
          </form>
        )}
      </ModalDialog>
    </div>
  );
}
