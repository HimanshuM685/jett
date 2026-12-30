import Link from "next/link";

const TABS = [["/dashboard", "Account"], ["/contribute", "Contributing"]] as const;

/** The two halves of a signed-in person's pages: what they spend, and what their computers earn. */
export function AccountTabs({ here }: { here: (typeof TABS)[number][0] }) {
  return (
    <nav className="choices glass self-start" aria-label="Your account">
      {TABS.map(([href, label]) => (
        <Link key={href} href={href} aria-current={href === here ? "page" : undefined}>{label}</Link>
      ))}
    </nav>
  );
}
