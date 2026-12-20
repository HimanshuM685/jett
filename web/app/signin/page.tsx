import { redirect } from "next/navigation";
import { currentUser } from "@/lib/session";
import { SignInButton } from "../ui";

export const dynamic = "force-dynamic";

export default async function SignIn() {
  if (await currentUser()) redirect("/dashboard");
  return (
    <section className="flex max-w-sm flex-col gap-4">
      <h1>Sign in</h1>
      <p className="text-sm opacity-80">One account for buying credit and for running nodes.</p>
      <SignInButton />
    </section>
  );
}
