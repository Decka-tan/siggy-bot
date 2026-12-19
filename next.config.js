/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Self-contained server with only the traced deps, small enough for the 2GB VPS.
  output: 'standalone',
};

module.exports = nextConfig;
