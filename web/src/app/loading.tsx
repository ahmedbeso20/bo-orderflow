export default function Loading() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="min-h-screen flex flex-col items-center justify-center bg-[var(--bg)] text-[var(--ink)] px-4 py-12"
    >
      <div className="of-card max-w-sm w-full p-8 text-center space-y-5">
        <div className="flex justify-center">
          <div
            aria-hidden="true"
            className="h-11 w-11 rounded-full border-4 border-[var(--border)] border-t-[var(--primary)] animate-spin"
          />
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-extrabold">جارٍ تحميل الصفحة…</p>
          <p className="text-xs text-[var(--muted)]">يُرجى الانتظار لحظة</p>
        </div>
        <div className="space-y-2.5 pt-2" aria-hidden="true">
          <div className="h-3 w-3/4 mx-auto rounded-full bg-[var(--surface-alt)] animate-pulse" />
          <div className="h-3 w-full rounded-full bg-[var(--surface-alt)] animate-pulse" />
          <div className="h-3 w-5/6 mx-auto rounded-full bg-[var(--surface-alt)] animate-pulse" />
        </div>
      </div>
    </div>
  );
}
