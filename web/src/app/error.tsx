'use client';

import React, { useEffect } from 'react';
import Link from 'next/link';
import { OrderFlowLogo } from '@/components/OrderFlowLogo';

interface RouteErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function RouteError({ error, reset }: RouteErrorProps) {
  useEffect(() => {
    // Log only digest/name in client console without displaying stack traces in UI
    console.error('OrderFlow route error boundary triggered', error.digest || error.name);
  }, [error]);

  return (
    <main className="min-h-screen flex items-center justify-center bg-[var(--bg)] text-[var(--ink)] px-4 py-12">
      <div
        role="alert"
        className="of-card max-w-md w-full p-8 text-center space-y-6 shadow-sm"
      >
        <div className="flex justify-center">
          <OrderFlowLogo size={40} wordmarkClassName="text-xl" />
        </div>

        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-100 text-2xl text-[var(--danger)] dark:bg-rose-950/50" aria-hidden="true">
          ⚠️
        </div>

        <div className="space-y-2">
          <h1 className="text-xl font-extrabold">حدث خطأ غير متوقع</h1>
          <p className="text-sm text-[var(--muted)] leading-relaxed">
            تعذّر عرض هذه الصفحة في الوقت الحالي. يُرجى إعادة المحاولة، أو العودة إلى الصفحة الرئيسية.
          </p>
          {error.digest && (
            <p className="text-xs text-[var(--muted)] pt-1">
              رمز المرجع:{' '}
              <span className="font-mono-num font-semibold" dir="ltr">
                {error.digest}
              </span>
            </p>
          )}
        </div>

        <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
          <button
            type="button"
            onClick={() => reset()}
            className="w-full sm:w-auto rounded-xl bg-[var(--primary)] hover:bg-[var(--primary-hover)] px-5 py-2.5 text-sm font-bold text-white transition-colors cursor-pointer"
          >
            إعادة المحاولة
          </button>
          <Link
            href="/"
            className="w-full sm:w-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-alt)] px-5 py-2.5 text-sm font-bold text-[var(--ink)] transition-colors"
          >
            الصفحة الرئيسية
          </Link>
        </div>
      </div>
    </main>
  );
}
