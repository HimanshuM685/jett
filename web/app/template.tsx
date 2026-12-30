import type { ReactNode } from "react";

/** Remounts on every navigation so each page enters smoothly while the background canvas stays alive. */
export default function Template({ children }: { children: ReactNode }) {
  return <div className="page-enter">{children}</div>;
}
