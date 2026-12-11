'use client';

import React, { useEffect } from 'react';

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  useEffect(() => {
    console.error('OrderFlow global error boundary triggered', error.digest || error.name);
  }, [error]);

  return (
    <html lang="ar" dir="rtl">
      <body
        dir="rtl"
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '1.5rem',
          backgroundColor: '#f8fafc',
          color: '#0f172a',
          fontFamily: '"Cairo", system-ui, -apple-system, sans-serif'
        }}
      >
        <main
          role="alert"
          style={{
            width: '100%',
            maxWidth: '28rem',
            backgroundColor: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '1rem',
            padding: '2rem',
            textAlign: 'center',
            boxShadow: '0 1px 3px rgba(15, 23, 42, 0.06)'
          }}
        >
          <div
            dir="ltr"
            style={{
              fontSize: '1.375rem',
              fontWeight: 800,
              letterSpacing: '-0.02em',
              marginBottom: '1.25rem',
              color: '#0f172a'
            }}
          >
            Order<span style={{ color: '#0c5ca4' }}>Flow</span>
          </div>

          <h1
            style={{
              fontSize: '1.25rem',
              fontWeight: 800,
              margin: '0 0 0.5rem 0'
            }}
          >
            تعذّر تحميل التطبيق
          </h1>
          <p
            style={{
              fontSize: '0.875rem',
              lineHeight: 1.7,
              color: '#475569',
              margin: '0 0 1rem 0'
            }}
          >
            واجهنا خطأ غير متوقع أثناء تشغيل الصفحة. يمكنك المحاولة مجددًا أو الرجوع إلى الصفحة الرئيسية.
          </p>

          {error.digest && (
            <p
              style={{
                fontSize: '0.75rem',
                color: '#64748b',
                margin: '0 0 1.25rem 0'
              }}
            >
              رمز المرجع:{' '}
              <span dir="ltr" style={{ fontFamily: 'ui-monospace, monospace', fontWeight: 600 }}>
                {error.digest}
              </span>
            </p>
          )}

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '0.75rem',
              justifyContent: 'center',
              marginTop: '1.25rem'
            }}
          >
            <button
              type="button"
              onClick={() => reset()}
              style={{
                backgroundColor: '#0c5ca4',
                color: '#ffffff',
                border: 'none',
                borderRadius: '0.75rem',
                padding: '0.625rem 1.25rem',
                fontSize: '0.875rem',
                fontWeight: 700,
                cursor: 'pointer'
              }}
            >
              إعادة المحاولة
            </button>
            <a
              href="/"
              style={{
                backgroundColor: '#ffffff',
                color: '#0f172a',
                border: '1px solid #e2e8f0',
                borderRadius: '0.75rem',
                padding: '0.625rem 1.25rem',
                fontSize: '0.875rem',
                fontWeight: 700,
                textDecoration: 'none'
              }}
            >
              العودة إلى الرئيسية
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
