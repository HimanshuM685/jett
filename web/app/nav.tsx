"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { SignOutButton } from "./ui";

export function SiteNav({ signedIn }: { signedIn: boolean }) {
  const path = usePathname();
  const navRef = useRef<HTMLElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const links = [
    ["/", "Jett"],
    ["/chats", "Chat"],
    ["/models", "Models"],
    ["/contributors", "Contributors"],
    ["/docs", "Docs"],
    ...(signedIn ? [["/dashboard", "Dashboard"]] : [["/signin", "Sign in"]]),
  ];

  // Slide the active pill smoothly between links across route changes and resizes.
  useEffect(() => {
    const nav = navRef.current;
    const thumb = thumbRef.current;
    if (!nav || !thumb) return;
    const place = () => {
      const active = nav.querySelector<HTMLElement>("[aria-current='page']");
      if (!active) {
        thumb.style.opacity = "0";
        return;
      }
      thumb.style.opacity = "1";
      Object.assign(thumb.style, {
        translate: `${active.offsetLeft}px ${active.offsetTop}px`,
        width: `${active.offsetWidth}px`,
        height: `${active.offsetHeight}px`,
      });
    };
    const watch = new ResizeObserver(place);
    watch.observe(nav);
    for (const el of nav.children) {
      if (el !== thumb) watch.observe(el);
    }
    place();
    return () => watch.disconnect();
  }, [path, signedIn]);

  return (
    <header className="top-bar">
      <nav ref={navRef} className="site-nav choices glass" aria-label="Main">
        <span ref={thumbRef} className="thumb nav-thumb" aria-hidden="true" />
        {links.map(([href, label]) => {
          const here =
            path === href ||
            (["/docs", "/chats"].includes(href) && path.startsWith(`${href}/`)) ||
            (href === "/dashboard" && path === "/contribute");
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
