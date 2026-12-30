"use client";
import { useEffect, useRef, type ReactNode } from "react";

/**
 * Gently fades and lifts below-the-fold sections when they enter the viewport.
 * Above-the-fold content, jumped-past sections, and reduced-motion users stay visible.
 */
export function Reveal({ children, className = "", delay = 0 }: { children: ReactNode; className?: string; delay?: number }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (el.getBoundingClientRect().top <= window.innerHeight * 0.96) return;

    let done = false;
    const show = () => {
      if (done) return;
      done = true;
      el.classList.remove("reveal-wait");
      el.classList.add("reveal-in");
      observer.disconnect();
      window.removeEventListener("scroll", check);
    };

    const check = () => {
      if (el.getBoundingClientRect().top <= window.innerHeight * 0.98) show();
    };

    el.style.setProperty("--reveal-delay", `${delay}ms`);
    el.classList.add("reveal-wait");
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting || entry.boundingClientRect.top <= window.innerHeight) show();
      },
      { threshold: 0.01 },
    );
    observer.observe(el);
    window.addEventListener("scroll", check, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", check);
    };
  }, [delay]);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
