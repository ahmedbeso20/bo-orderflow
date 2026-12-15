import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import { Alexandria, Cairo, IBM_Plex_Mono } from 'next/font/google';
import './globals.css';
import { ThemeProvider } from '@/components/ThemeProvider';
import { PwaRegistrar } from '@/components/PwaRegistrar';

export const dynamic = 'force-dynamic';

const cairo = Cairo({
  subsets: ['arabic', 'latin'],
  weight: ['400', '500', '600', '700', '800'],
  variable: '--font-cairo',
  display: 'swap'
});

const alexandria = Alexandria({
  subsets: ['arabic', 'latin'],
  weight: ['600', '700', '800'],
  variable: '--font-alexandria',
  display: 'swap'
});

const ibmPlexMono = IBM_Plex_Mono({
  subsets: ['latin'],
  weight: ['500', '600', '700'],
  variable: '--font-ibm-plex-mono',
  display: 'swap'
});

function resolveMetadataBase(): URL {
  try {
    return new URL(process.env.APP_URL || 'http://localhost:3001');
  } catch {
    return new URL('http://localhost:3001');
  }
}

const DEFAULT_TITLE = 'OrderFlow — إدارة متاجر أمازون ونون وجوميا وترينديول وكنز';
const DEFAULT_DESCRIPTION =
  'لوحة تحكم موحّدة لإدارة متاجرك على أمازون مصر ونون وجوميا وترينديول وكنز بالجنيه المصري — مخزون موحّد، أرباح حقيقية، تحصيلات COD وفواتير وذكاء اصطناعي.';

export const metadata: Metadata = {
  metadataBase: resolveMetadataBase(),
  title: {
    default: DEFAULT_TITLE,
    template: '%s | OrderFlow'
  },
  description: DEFAULT_DESCRIPTION,
  manifest: '/manifest.webmanifest',
  icons: {
    icon: '/icon.svg',
    apple: '/icon-192.png'
  },
  openGraph: {
    type: 'website',
    locale: 'ar_EG',
    siteName: 'OrderFlow',
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: 'OrderFlow' }]
  },
  twitter: {
    card: 'summary_large_image',
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    images: ['/og-image.png']
  },
  robots: {
    index: true,
    follow: true
  }
};

export const viewport: Viewport = {
  themeColor: '#09172E',
  width: 'device-width',
  initialScale: 1
};

const THEME_INIT_SCRIPT =
  'try{var t=localStorage.getItem("orderflow_theme");var m=document.querySelector(\'meta[name="color-scheme"]\');if(t==="dark"||t==="light"){if(m)m.content=t;document.documentElement.classList.toggle("dark",t==="dark");}else{var d=window.matchMedia("(prefers-color-scheme: dark)").matches;if(m)m.content="light dark";document.documentElement.classList.toggle("dark",d);}}catch(e){}';

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const hdrs = await headers();
  const nonce = hdrs.get('x-nonce') || undefined;

  return (
    <html
      lang="ar"
      dir="rtl"
      suppressHydrationWarning
      className={`${cairo.variable} ${alexandria.variable} ${ibmPlexMono.variable}`}
    >
      <head>
        <meta name="color-scheme" content="light dark" />
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen antialiased">
        <ThemeProvider>
          {children}
          <PwaRegistrar />
        </ThemeProvider>
      </body>
    </html>
  );
}
