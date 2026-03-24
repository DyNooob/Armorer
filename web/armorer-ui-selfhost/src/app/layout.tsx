import type { Metadata } from "next";
import "./globals.css";
import { UiTokenGate } from "@/components/ui-token-gate";

export const metadata: Metadata = {
  title: "Armorer Ops UI",
  description: "Self-hosted operational UI for Armorer",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-zinc-950 text-zinc-50 antialiased">
        <UiTokenGate>{children}</UiTokenGate>
      </body>
    </html>
  );
}
