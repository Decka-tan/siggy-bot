import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        bg: '#050505',
        surface: '#121212',
        border: 'rgba(255, 255, 255, 0.08)',
        accent: '#FFD700',
        'text-primary': '#fafafa',
        'text-secondary': '#a3a3a3',
      },
      fontFamily: {
        sans: ['var(--font-sans)'],
        mono: ['var(--font-mono)'],
        display: ['var(--font-display)'],
      },
    },
  },
  plugins: [],
  // Taps on iPhone should not leave hover colours stuck on.
  future: { hoverOnlyWhenSupported: true },
};

export default config;
