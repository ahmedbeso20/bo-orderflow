import React from 'react';

interface OrderFlowLogoProps {
  size?: number;
  showWordmark?: boolean;
  wordmarkClassName?: string;
  className?: string;
}

const MARK_ASPECT_RATIO = 163 / 138;

export function OrderFlowLogo({
  size = 36,
  showWordmark = true,
  wordmarkClassName = 'text-[1.375rem]',
  className = ''
}: OrderFlowLogoProps) {
  const markWidth = Math.round(size * MARK_ASPECT_RATIO);

  return (
    <span
      dir="rtl"
      className={`group inline-flex items-center gap-2.5 select-none ${className}`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/logo-mark.png?v=7"
        alt={showWordmark ? '' : 'OrderFlow'}
        aria-hidden={showWordmark ? true : undefined}
        width={markWidth}
        height={size}
        decoding="async"
        style={{ width: `${markWidth}px`, height: `${size}px` }}
        className="shrink-0 object-contain transition-transform duration-200 group-hover:scale-[1.04] drop-shadow-[0_6px_14px_rgba(14,165,198,0.42)] dark:brightness-125 dark:saturate-110 dark:drop-shadow-[0_0_14px_rgba(34,211,238,0.5)]"
      />

      {showWordmark && (
        <span
          dir="ltr"
          style={{ fontFamily: 'var(--font-alexandria), "Alexandria", system-ui, sans-serif' }}
          className={`inline-flex items-baseline font-extrabold tracking-[-0.03em] leading-none text-[#09172E] dark:text-[#F8FAFC] translate-y-[0.5px] ${wordmarkClassName}`}
        >
          <span>Order</span>
          <span className="inline-block bg-gradient-to-br from-[#1AC5E2] via-[#0EA5C6] to-[#0D8BC8] dark:from-[#38E1F8] dark:via-[#17C5E2] dark:to-[#19A2E0] bg-clip-text text-transparent drop-shadow-[0_4px_12px_rgba(14,165,198,0.38)] dark:drop-shadow-[0_0_12px_rgba(34,211,238,0.48)]">
            Flow
          </span>
        </span>
      )}
    </span>
  );
}
