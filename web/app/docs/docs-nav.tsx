"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { NAV } from "./nav";

export function Sidebar() {
  const path = usePathname();
  return (
    <nav aria-label="Docs" className="flex flex-col gap-6 text-[0.925rem]">
      {NAV.map((g) => (
        <div key={g.title} className="flex flex-col gap-1">
          <p className="mb-1 font-semibold">{g.title}</p>
          {g.pages.map(([href, title]) => (
            <Link
              key={href}
              href={href}
              aria-current={path === href ? "page" : undefined}
              className={`rounded-md px-2.5 py-1 -ml-2.5 ${path === href ? "bg-accent-soft text-accent font-medium" : "text-muted hover:text-ink"}`}
            >
              {title}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}

/** The h2s of the page being read, found after it renders. */
export function OnThisPage() {
  const path = usePathname();
  const [heads, setHeads] = useState<{ id: string; text: string }[]>([]);
  useEffect(() => {
    // after the new page has painted
    const f = requestAnimationFrame(() =>
      setHeads([...document.querySelectorAll("article h2[id]")].map((h) => ({ id: h.id, text: h.textContent ?? "" }))),
    );
    return () => cancelAnimationFrame(f);
  }, [path]);
  if (heads.length < 2) return null;
  return (
    <nav aria-label="On this page" className="flex flex-col gap-2 text-sm">
      <p className="font-semibold">On this page</p>
      {heads.map((h) => <a key={h.id} href={`#${h.id}`} className="text-muted hover:text-ink">{h.text}</a>)}
    </nav>
  );
}

/** Previous and next page, in sidebar order. */
export function PrevNext() {
  const path = usePathname();
  const all = NAV.flatMap((g) => g.pages);
  const i = all.findIndex(([h]) => h === path);
  const [prev, next] = [all[i - 1], all[i + 1]];
  return (
    <div className="mt-16 flex justify-between gap-4 border-t border-line pt-6 text-sm">
      {prev ? <Link href={prev[0]} className="flex flex-col"><span className="muted">Previous</span><span className="font-medium text-accent">{prev[1]}</span></Link> : <span />}
      {next && <Link href={next[0]} className="flex flex-col text-right"><span className="muted">Next</span><span className="font-medium text-accent">{next[1]}</span></Link>}
    </div>
  );
}
