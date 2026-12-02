'use client';

import React, { useId } from 'react';

interface OrderFlowLogoProps {
  size?: number;
  showWordmark?: boolean;
  wordmarkClassName?: string;
  className?: string;
}

export function OrderFlowLogo({
  size = 38,
  showWordmark = true,
  wordmarkClassName = 'text-xl',
  className = ''
}: OrderFlowLogoProps) {
  const uid = useId().replace(/:/g, '');
  const bgId = `of-sq-bg-${uid}`;
  const rimId = `of-sq-rim-${uid}`;
  const topId = `of-cube-top-${uid}`;
  const lowId = `of-cube-low-${uid}`;
  const bevelId = `of-arrow-bevel-${uid}`;

  return (
    <span className={`inline-flex items-center gap-2.5 select-none ${className}`}>
      <svg
        width={size}
        height={size}
        viewBox="0 0 120 120"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="shrink-0 drop-shadow-[0_6px_14px_rgba(11,87,164,0.22)] dark:drop-shadow-[0_6px_16px_rgba(14,165,198,0.28)]"
      >
        <defs>
          <linearGradient id={bgId} x1="12" y1="8" x2="108" y2="114" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#19C3DC" />
            <stop offset="44%" stopColor="#0EA5C6" />
            <stop offset="76%" stopColor="#0B74B8" />
            <stop offset="100%" stopColor="#0B57A4" />
          </linearGradient>
          <linearGradient id={rimId} x1="14" y1="10" x2="106" y2="110" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.34" />
            <stop offset="50%" stopColor="#FFFFFF" stopOpacity="0.08" />
            <stop offset="100%" stopColor="#062B54" stopOpacity="0.22" />
          </linearGradient>
          <linearGradient id={topId} x1="24" y1="20" x2="80" y2="68" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#EAF7FD" />
          </linearGradient>
          <linearGradient id={lowId} x1="44" y1="95" x2="92" y2="56" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#C6E8F8" />
            <stop offset="100%" stopColor="#E7F6FD" />
          </linearGradient>
          <linearGradient id={bevelId} x1="16" y1="96" x2="104" y2="28" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#B9E2F6" />
            <stop offset="100%" stopColor="#DDF3FC" />
          </linearGradient>
        </defs>

        <rect x="4" y="4" width="112" height="112" rx="28" fill={`url(#${bgId})`} />
        <rect x="4.75" y="4.75" width="110.5" height="110.5" rx="27.25" stroke={`url(#${rimId})`} strokeWidth="1.5" />

        <path d="M25.5 76V37.2L58 18.4L81 31.6" stroke={`url(#${topId})`} strokeWidth="6.2" strokeLinecap="butt" strokeLinejoin="miter" strokeMiterlimit="6" />
        <path d="M25.5 37.2L58 56L73.5 47" stroke={`url(#${topId})`} strokeWidth="6.2" strokeLinecap="butt" strokeLinejoin="miter" strokeMiterlimit="6" />
        <path d="M41.5 27.9L73 46.1" stroke={`url(#${topId})`} strokeWidth="6" strokeLinecap="butt" />
        <path d="M58 56V66.2" stroke={`url(#${topId})`} strokeWidth="6.2" strokeLinecap="butt" />
        <path d="M41.2 85.2L58 95L90.5 76.2V57.5" stroke={`url(#${lowId})`} strokeWidth="6.2" strokeLinecap="butt" strokeLinejoin="miter" strokeMiterlimit="6" />

        <path d="M12.5 96L42.8 56.8L58.4 70.6L86.2 40.4L77.5 34.4L107.5 24.5L101.6 55.2L93.8 48.6L58.6 86.6L43.6 73.2L27.8 96H12.5Z" fill={`url(#${bevelId})`} />
        <path d="M12.5 96L42.8 56.8L58.4 70.6L86.2 40.4L77.5 34.4L107.5 24.5L99 50.8L92.2 45.2L58.4 81.8L43.4 68.6L22.8 96H12.5Z" fill="#FFFFFF" />
      </svg>

      {showWordmark && (
        <span dir="ltr" className={`font-extrabold tracking-tight leading-none text-[var(--ink)] ${wordmarkClassName}`}>
          Order
          <span className="bg-gradient-to-r from-[#0EA5C6] to-[#0B74B8] dark:from-[#22D3EE] dark:to-[#38BDF8] bg-clip-text text-transparent">
            Flow
          </span>
        </span>
      )}
    </span>
  );
}
