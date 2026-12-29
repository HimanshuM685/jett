import type { Metadata } from "next";
import { OnThisPage, PrevNext, Sidebar } from "./docs-nav";

export const metadata: Metadata = { title: { default: "Docs", template: "%s · Jett docs" } };

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid gap-10 lg:grid-cols-[13rem_minmax(0,1fr)_11rem]">
      <aside className="lg:sticky lg:top-24 lg:self-start">
        <details className="lg:hidden panel" >
          <summary className="cursor-pointer font-medium">Docs menu</summary>
          <div className="mt-4"><Sidebar /></div>
        </details>
        <div className="hidden lg:block"><Sidebar /></div>
      </aside>
      <article className="prose min-w-0">
        {children}
        <PrevNext />
      </article>
      <aside className="hidden lg:sticky lg:top-24 lg:block lg:self-start"><OnThisPage /></aside>
    </div>
  );
}
