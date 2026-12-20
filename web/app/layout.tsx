import type { Metadata } from "next";
import Link from "next/link";
import { Geist, Geist_Mono } from "next/font/google";
import { currentUser } from "@/lib/session";
import { SignOutButton } from "./ui";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

// The nav depends on the session, so nothing is prerendered at build time.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Jett",
  description: "Pay-per-use AI inference on Stellar, served by community nodes.",
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const user = await currentUser();
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full">
        <header className="border-b border-black/10 dark:border-white/15">
          <nav className="mx-auto flex max-w-4xl items-center gap-5 px-5 py-3 text-sm">
            <Link href="/" className="font-semibold">Jett</Link>
            <Link href="/contributors">Contributors</Link>
            {user && <Link href="/dashboard">Dashboard</Link>}
            {user && <Link href="/contribute">Run a node</Link>}
            <span className="ml-auto">{user ? <SignOutButton /> : <Link href="/signin">Sign in</Link>}</span>
          </nav>
        </header>
        <main className="mx-auto flex max-w-4xl flex-col gap-10 px-5 py-10">{children}</main>
      </body>
    </html>
  );
}
