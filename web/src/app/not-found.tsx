import Link from 'next/link';
import { OrderFlowLogo } from '@/components/OrderFlowLogo';

export default function NotFound() {
  return (
    <main className="min-h-screen flex items-center justify-center bg-[var(--bg)] text-[var(--ink)] px-4 py-12">
      <div className="of-card max-w-md w-full p-8 text-center space-y-6 shadow-sm">
        <div className="flex justify-center">
          <Link href="/" aria-label="العودة إلى الرئيسية - OrderFlow">
            <OrderFlowLogo size={42} wordmarkClassName="text-2xl" />
          </Link>
        </div>

        <div className="space-y-2">
          <p className="font-mono-num text-6xl font-extrabold tracking-tight text-[var(--primary)]">
            404
          </p>
          <h1 className="text-xl font-extrabold">الصفحة المطلوبة غير موجودة</h1>
          <p className="text-sm text-[var(--muted)] leading-relaxed">
            ربما تم نقل الرابط أو حذفه، أو أن العنوان الذي أدخلته غير صحيح. يمكنك العودة إلى الصفحة الرئيسية أو المتابعة من لوحة التحكم.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
          <Link
            href="/"
            className="w-full sm:w-auto rounded-xl bg-[var(--primary)] hover:bg-[var(--primary-hover)] px-5 py-2.5 text-sm font-bold text-white transition-colors"
          >
            العودة إلى الرئيسية
          </Link>
          <Link
            href="/dashboard"
            className="w-full sm:w-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)] px-5 py-2.5 text-sm font-bold text-[var(--ink)] transition-colors"
          >
            لوحة التحكم
          </Link>
        </div>
      </div>
    </main>
  );
}
