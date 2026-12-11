import type { NextConfig } from 'next';

const API_ORIGIN = (process.env.API_ORIGIN || 'http://127.0.0.1:3000').replace(/\/$/, '');
const ALLOW_IFRAME = process.env.ALLOW_IFRAME === '1' || process.env.ALLOW_IFRAME === 'true';
const IS_PROD = process.env.NODE_ENV === 'production';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-DNS-Prefetch-Control', value: 'off' },
  { key: 'X-Permitted-Cross-Domain-Policies', value: 'none' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  ...(ALLOW_IFRAME ? [] : [{ key: 'X-Frame-Options', value: 'DENY' }]),
  ...(IS_PROD ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains; preload' }] : [])
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  turbopack: {
    root: __dirname
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders
      }
    ];
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${API_ORIGIN}/api/:path*`
      },
      {
        source: '/js/print.js',
        destination: `${API_ORIGIN}/js/print.js`
      }
    ];
  }
};

export default nextConfig;
