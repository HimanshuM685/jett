import type { MDXComponents } from "mdx/types";
import Link from "next/link";
import type { ReactNode } from "react";
import { Code } from "@/app/ui";

/** "Earnings and payouts" -> "earnings-and-payouts", for the "On this page" links. */
function slug(children: ReactNode): string {
  const text = (n: ReactNode): string =>
    typeof n === "string" || typeof n === "number" ? String(n)
      : Array.isArray(n) ? n.map(text).join("")
      : n && typeof n === "object" && "props" in n ? text((n.props as { children?: ReactNode }).children)
      : "";
  return text(children).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function useMDXComponents(components: MDXComponents): MDXComponents {
  return {
    h2: ({ children }) => <h2 id={slug(children)}>{children}</h2>,
    h3: ({ children }) => <h3 id={slug(children)}>{children}</h3>,
    a: ({ href = "", children }) =>
      href.startsWith("/") ? <Link href={href}>{children}</Link> : <a href={href} target="_blank" rel="noreferrer">{children}</a>,
    // fenced code blocks get a copy button
    pre: ({ children }) => {
      const code = (children as { props?: { children?: string } })?.props?.children;
      return typeof code === "string" ? <Code>{code.replace(/\n$/, "")}</Code> : <pre>{children}</pre>;
    },
    table: (p) => <div className="table-wrap"><table {...p} /></div>,
    ...components,
  };
}
