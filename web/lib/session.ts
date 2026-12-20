import { redirect } from "next/navigation";
import { auth } from "./auth";
import { db } from "./db";

export type User = { id: string; name: string; email: string };

/** The signed-in user, or null. */
export async function currentUser(): Promise<User | null> {
  const { data: session } = await auth().getSession();
  const u = session?.user;
  return u ? { id: u.id, name: u.name ?? "", email: u.email ?? "" } : null;
}

/** The signed-in user with an account row, for pages and actions that need one. */
export async function requireUser(): Promise<User> {
  const user = await currentUser();
  if (!user) redirect("/signin");
  await db.query("INSERT INTO accounts (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [user.id]);
  return user;
}
