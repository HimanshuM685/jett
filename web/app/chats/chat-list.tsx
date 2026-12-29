"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import type { Chat } from "@/lib/chats";

/** Past chats, newest first. On a phone it opens with a button. */
export function ChatList({ chats, credit }: { chats: Chat[]; credit: string }) {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  return (
    <aside className="chat-list panel" aria-label="Your chats">
      <div className="flex items-center gap-2">
        <Link className="btn flex-1" href="/chats" onClick={() => setOpen(false)}>New chat</Link>
        <button type="button" className="btn-quiet lg:hidden" aria-expanded={open} onClick={() => setOpen(!open)}>Chats</button>
      </div>
      <nav aria-label="Past chats" className={open ? "" : "max-lg:hidden"}>
        {chats.map((c) => (
          <Link key={c.id} href={`/chats/${c.id}`} title={c.title} aria-current={path === `/chats/${c.id}` ? "page" : undefined} onClick={() => setOpen(false)}>
            {c.title}
          </Link>
        ))}
        {chats.length === 0 && <p className="small muted">Your chats will be listed here.</p>}
      </nav>
      <p className={`small muted ${open ? "" : "max-lg:hidden"}`}>
        Credit: {credit}. <Link className="link" href="/dashboard">Add more</Link>
      </p>
    </aside>
  );
}
