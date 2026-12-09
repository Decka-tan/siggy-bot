import type { Metadata, Viewport } from 'next';

// Home-screen web app for /invoice/keuangan only; the other invoice pages keep
// the site's defaults.
export const metadata: Metadata = {
  manifest: '/invoice/keuangan/manifest.webmanifest',
  applicationName: 'Siggy Keuangan',
  appleWebApp: { capable: true, title: 'Keuangan', statusBarStyle: 'black-translucent' },
  icons: {
    icon: [{ url: '/keuangan/icon-192.png', sizes: '192x192', type: 'image/png' }],
    apple: [{ url: '/keuangan/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#09090B',
  colorScheme: 'dark',
};

export default function FinanceLayout({ children }: { children: React.ReactNode }) {
  return children;
}
