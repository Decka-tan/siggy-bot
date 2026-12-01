// Self-hosted (app/fonts): the CI build can't fetch Google Fonts reliably.
import localFont from 'next/font/local';
import './card.css';

const rajdhani = localFont({
  src: [
    { path: '../fonts/rajdhani-300.woff2', weight: '300', style: 'normal' },
    { path: '../fonts/rajdhani-400.woff2', weight: '400', style: 'normal' },
    { path: '../fonts/rajdhani-500.woff2', weight: '500', style: 'normal' },
    { path: '../fonts/rajdhani-600.woff2', weight: '600', style: 'normal' },
    { path: '../fonts/rajdhani-700.woff2', weight: '700', style: 'normal' },
  ],
  variable: '--font-rajdhani',
  display: 'swap',
});

export const metadata = {
  title: 'Ritual Card Generator · Siggy',
  description: 'Generate a Ritual contributor card for any member — live Discord data, downloadable as PNG.',
};

export default function CardLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className={rajdhani.variable}>
      {children}
    </div>
  );
}
