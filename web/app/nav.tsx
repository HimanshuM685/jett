"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { SignOutButton } from "./ui";

export function SiteNav({ signedIn }: { signedIn: boolean }) {
  const path = usePathname();
  const links = [
    ["/", "Jett"],
    ["/docs", "Docs"],
    ["/models", "Models"],
    ["/contributors", "Contributors"],
    ...(signedIn ? [["/dashboard", "Dashboard"]] : [["/signin", "Sign in"]]),
  ];
  return (
    <header className="top-bar">
      <nav className="site-nav choices glass" aria-label="Main">
        {links.map(([href, label]) => {
          const here = path === href || (href === "/docs" && path.startsWith("/docs/")) || (href === "/contributors" && path === "/contribute");
          return (
            <Link key={href} href={href} className={href === "/" ? "mark" : undefined} aria-current={here ? "page" : undefined}>
              {label}
            </Link>
          );
        })}
        {signedIn && <SignOutButton />}
      </nav>
    </header>
  );
}
