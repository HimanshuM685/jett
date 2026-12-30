import Link from "next/link";

export default function NoChat() {
  return (
    <section className="new-chat">
      <h1>This chat doesn&apos;t exist</h1>
      <p className="muted">It may have been deleted. <Link className="link" href="/chats">Start a new one</Link></p>
    </section>
  );
}
