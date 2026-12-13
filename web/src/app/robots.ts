import type { MetadataRoute } from 'next';

export const dynamic = 'force-dynamic';

export default function robots(): MetadataRoute.Robots {
  const baseUrl = (
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.APP_URL ||
    'https://orderflow.eg'
  ).replace(/\/+$/, '');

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
