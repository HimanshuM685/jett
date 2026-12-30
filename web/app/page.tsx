import Link from "next/link";
import { currentUser } from "@/lib/session";
import { FieldControls } from "./field/controls";

export const dynamic = "force-dynamic";

export default async function Home() {
  const user = await currentUser();
  return (
    <section className="home-minimal">
      <div className="home-center">
        <div className="flex flex-col items-center gap-3 hero-anim">
          <h1 className="home-wordmark">jett</h1>
          <p className="home-sub">AI Inference X402</p>
        </div>
        <div className="hero-anim flex flex-wrap items-center justify-center gap-5" style={{ animationDelay: "90ms" }}>
          <Link className="btn btn-lg" href={user ? "/dashboard" : "/signin"}>
            {user ? "Dashboard" : "Get started"}
          </Link>
          <Link className="home-link" href="/models">
            Models <span aria-hidden="true">→</span>
          </Link>
        </div>
      </div>
      <FieldControls />
    </section>
  );
}
