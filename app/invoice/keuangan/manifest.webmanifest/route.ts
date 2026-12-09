// Web app manifest for "Add to Home Screen" (iPhone, Android, desktop Chrome).
// Scope is /invoice/ so the Discord login round trip (/invoice/auth/...) stays in the app.
export const dynamic = 'force-static';

export function GET() {
  const manifest = {
    id: '/invoice/keuangan',
    name: 'Siggy Keuangan',
    short_name: 'Keuangan',
    description: 'Saldo dan mutasi BCA, dari Siggy.',
    start_url: '/invoice/keuangan',
    scope: '/invoice/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#09090B',
    theme_color: '#09090B',
    lang: 'id',
    icons: [
      { src: '/keuangan/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/keuangan/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/keuangan/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  return new Response(JSON.stringify(manifest), {
    headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=3600' },
  });
}
