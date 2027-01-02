import { cookies } from "next/headers";
import { fromOurPage } from "@/lib/chats";
import { db } from "@/lib/db";
import { checkChallenge, COOKIE, SESSION_SECONDS, sessionCookie } from "@/lib/wallet-session";

export async function POST(req: Request) {
  // A cross-site form could otherwise sign a visitor into someone else's account.
  if (!fromOurPage(req.headers)) return Response.json({ error: "sign in on this website" }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const c = {
    address: String(body.address ?? ""),
    nonce: String(body.nonce ?? ""),
    expires: Number(body.expires),
    signature: String(body.signature ?? ""),
  };
  const problem = checkChallenge(req.headers.get("host") ?? "", c);
  if (problem) return Response.json({ error: problem }, { status: 401 });
  // the account's wallet is the one that signed in
  await db.query("INSERT INTO accounts (user_id, payout_address) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
    `stellar:${c.address}`, c.address,
  ]);
  (await cookies()).set(COOKIE, sessionCookie(c.address), {
    httpOnly: true,
    secure: new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_SECONDS,
  });
  return Response.json({ ok: true });
}
