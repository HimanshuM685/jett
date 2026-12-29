import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { Geist, Geist_Mono } from "next/font/google";
import { config } from "@/lib/config";
import { currentUser } from "@/lib/session";
import { FieldProvider } from "./field/field";
import { SiteNav } from "./nav";
import "./globals.css";

const sans = Geist({ variable: "--font-sans-face", subsets: ["latin"] });
const mono = Geist_Mono({ variable: "--font-mono-face", subsets: ["latin"] });

// The nav depends on the session, so nothing is prerendered at build time.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { default: "Jett: AI answers, paid by the token in USDC", template: "%s · Jett" },
  description: "An OpenAI-compatible API served by community nodes. Pay for the tokens you use in USDC on Stellar.",
};

export const viewport: Viewport = { themeColor: "#06070c", viewportFit: "cover" };

const GITHUB = "https://github.com/HimanshuM685/jett";

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const user = await currentUser();
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">
        <FieldProvider>
          <SiteNav signedIn={!!user} />
          <main className="mx-auto w-full max-w-6xl flex-1 px-5 pt-10 pb-16 sm:px-8 has-[.hero]:pt-0">{children}</main>
          <footer className="border-t border-line bg-paper/80">
            <div className="mx-auto flex max-w-6xl flex-wrap gap-x-8 gap-y-3 px-5 py-8 text-sm text-muted sm:px-8">
              <span>{config.network() === "stellar:testnet" ? "Jett runs on Stellar testnet. Payments use test USDC." : "Jett runs on Stellar."}</span>
              <span className="ml-auto flex gap-6">
                <Link href="/docs" className="hover:text-ink">Docs</Link>
                <Link href="/docs/nodes" className="hover:text-ink">Run a node</Link>
                <Link href="/contributors" className="hover:text-ink">Payments</Link>
                <a href={GITHUB} className="hover:text-ink">GitHub</a>
              </span>
            </div>
          </footer>
        </FieldProvider>
      </body>
    </html>
  );
}
