import { cookies } from "next/headers";
import { fromOurPage } from "@/lib/chats";
import { COOKIE } from "@/lib/wallet-session";

export async function POST(req: Request) {
  if (!fromOurPage(req.headers)) return Response.json({ error: "sign out on this website" }, { status: 403 });
  (await cookies()).delete(COOKIE);
  return Response.json({ ok: true });
}
