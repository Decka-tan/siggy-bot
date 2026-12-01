import type { Metadata } from 'next';
// Self-hosted (app/fonts): the CI build can't fetch Google Fonts reliably.
import localFont from 'next/font/local';

// Rounded, chunky type — it echoes the shape language of the PloPlo
// characters (soft 3D stars). A neutral grotesk fights the artwork.
const display = localFont({
  src: [
    { path: '../fonts/baloo2-700.woff2', weight: '700', style: 'normal' },
    { path: '../fonts/baloo2-800.woff2', weight: '800', style: 'normal' },
  ],
  display: 'swap',
  variable: '--ploplo-display',
});

const body = localFont({
  src: [
    { path: '../fonts/fredoka-400.woff2', weight: '400', style: 'normal' },
    { path: '../fonts/fredoka-500.woff2', weight: '500', style: 'normal' },
    { path: '../fonts/fredoka-600.woff2', weight: '600', style: 'normal' },
  ],
  display: 'swap',
  variable: '--ploplo-body',
});

export const metadata: Metadata = {
  title: 'PloPlo Holder — Ritual community registry',
  description: 'Every member holding the PloPlo Holder badge in the Ritual Discord.',
};

export default function PloPloLayout({ children }: { children: React.ReactNode }) {
  return <div className={`${display.variable} ${body.variable}`}>{children}</div>;
}
