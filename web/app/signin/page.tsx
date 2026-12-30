import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { isAuthConfigured } from "@/lib/auth";
import { currentUser } from "@/lib/session";
import { passphrase } from "@/lib/stellar";
import { SignInOptions } from "../ui";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in" };

export default async function SignIn({ searchParams }: PageProps<"/signin">) {
  const { to: next } = await searchParams;
  const to = next === "contribute" || next === "chats" ? `/${next}` : "/dashboard";
  if (await currentUser()) redirect(to);
  return (
    <section className="panel mx-auto my-6 flex max-w-md flex-col gap-8">
      <div className="flex flex-col gap-3">
        <h1 className="text-[2.25rem]">Sign in to Jett</h1>
        <p className="muted">
          One account for chatting, buying credit, creating API keys and contributing a computer. Every account comes with a
          Stellar wallet: yours, or one we make for you.
        </p>
      </div>
      <SignInOptions passphrase={passphrase()} to={to} googleConfigured={isAuthConfigured()} />
      <p className="small muted">
        New here? Signing in creates your account. <Link className="link" href="/docs/getting-started">How accounts and wallets work</Link>
      </p>
    </section>
  );
}
