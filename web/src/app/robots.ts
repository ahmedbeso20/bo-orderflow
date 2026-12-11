import type { MetadataRoute } from 'next';

const baseUrl = (
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.APP_URL ||
  'https://orderflow.eg'
).replace(/\/+$/, '');

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      disallow: [
        '/api/',
        '/dashboard',
        '/owner',
        '/admin',
        '/moderator',
        '/setup-2fa',
        '/reset-password',
        '/verify-email'
      ]
    },
    sitemap: `${baseUrl}/sitemap.xml`
  };
}
