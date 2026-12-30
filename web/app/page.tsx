import Link from "next/link";
import { catalogModels } from "@/lib/catalog";
import { config } from "@/lib/config";
import { currentUser } from "@/lib/session";
import { Composer } from "./composer";
import { FieldControls } from "./field/controls";

export const dynamic = "force-dynamic";

export default async function Home() {
  const [{ list }, user] = await Promise.all([catalogModels(), currentUser()]);
  return (
    <section className="home-minimal">
      <div className="home-center">
        <div className="flex flex-col items-center gap-3 hero-anim">
          <h1 className="home-wordmark">jett</h1>
          <p className="home-sub">AI Inference X402</p>
        </div>
        <div className="hero-anim flex w-full flex-col items-center gap-6" style={{ animationDelay: "90ms" }}>
          <Composer models={list} signedIn={!!user} canSearch={config.search()} />
          <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-3">
            <Link className="home-link" href={user ? "/dashboard" : "/signin"}>
              {user ? "Dashboard" : "Get an API key"} <span aria-hidden="true">→</span>
            </Link>
            <Link className="home-link" href={user ? "/contribute" : "/signin?to=contribute"}>
              Earn with your computer <span aria-hidden="true">→</span>
            </Link>
          </div>
        </div>
      </div>
      <FieldControls />
    </section>
  );
}
