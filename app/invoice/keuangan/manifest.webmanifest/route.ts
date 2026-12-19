// Web app manifest for "Add to Home Screen" (iPhone, Android, desktop Chrome).
// Scope is /invoice/ so the Discord login round trip (/invoice/auth/...) stays in the app.
export const dynamic = 'force-static';

export function GET() {
  const manifest = {
    id: '/invoice/keuangan',
    name: 'Siggy Finance',
    short_name: 'Siggy Finance',
    description: 'Saldo dan mutasi BCA, dari Siggy.',
    start_url: '/invoice/keuangan',
    scope: '/invoice/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#0B0A07',
    theme_color: '#0B0A07',
    lang: 'id',
    icons: [
      { src: '/keuangan/icon-192.png?v=3', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/keuangan/icon-512.png?v=3', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/keuangan/icon-maskable-512.png?v=3', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  return new Response(JSON.stringify(manifest), {
    headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=3600' },
  });
}
