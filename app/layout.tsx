import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Siggy",
  description: "Siggy split bills",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id">
      <body className="dark min-h-screen bg-bg text-text-primary selection:bg-accent selection:text-black">
        {children}
      </body>
    </html>
  );
}
