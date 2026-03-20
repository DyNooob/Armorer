import type { Metadata } from "next";
import "./globals.css";
import { TopNav } from "@/components/top-nav";

export const metadata: Metadata = {
  title: "Armorer Ops UI",
  description: "Self-hosted operational UI for Armorer",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-zinc-950 text-zinc-50 antialiased">
        <TopNav />
        <main className="mx-auto min-h-[calc(100vh-4rem)] max-w-7xl px-4 py-8">{children}</main>
      </body>
    </html>
  );
}

