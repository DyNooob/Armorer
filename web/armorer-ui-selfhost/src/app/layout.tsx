import type { Metadata } from "next";
import Script from "next/script";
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
        <Script id="armorer-randomuuid-polyfill" strategy="beforeInteractive">
          {`
            (() => {
              const g = typeof globalThis !== "undefined" ? globalThis : window;
              if (!g.crypto) {
                g.crypto = {};
              }
              if (typeof g.crypto.randomUUID === "function") {
                return;
              }
              const fallback = () => {
                const bytes = new Uint8Array(16);
                if (typeof g.crypto.getRandomValues === "function") {
                  g.crypto.getRandomValues(bytes);
                } else {
                  for (let index = 0; index < bytes.length; index += 1) {
                    bytes[index] = Math.floor(Math.random() * 256);
                  }
                }
                bytes[6] = (bytes[6] & 15) | 64;
                bytes[8] = (bytes[8] & 63) | 128;
                const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
                return [
                  hex.slice(0, 8),
                  hex.slice(8, 12),
                  hex.slice(12, 16),
                  hex.slice(16, 20),
                  hex.slice(20),
                ].join("-");
              };
              g.crypto.randomUUID = fallback;
            })();
          `}
        </Script>
        <UiTokenGate>{children}</UiTokenGate>
      </body>
    </html>
  );
}
