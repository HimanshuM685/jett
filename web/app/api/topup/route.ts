import { config } from "@/lib/config";
import { fromOurPage } from "@/lib/chats";
import { currentUser } from "@/lib/session";

// Forwards an x402 top-up for the signed-in user to the coordinator, which holds the payment logic.
export async function POST(req: Request) {
  if (!fromOurPage(req.headers)) return Response.json({ error: "top up on this website, or use /v1/credits/topup" }, { status: 403 });
  const user = await currentUser();
  if (!user) return Response.json({ error: "sign in first" }, { status: 401 });
  const headers = new Headers({
    "content-type": "application/json",
    "x-jett-internal": config.internalToken(),
    "x-jett-user": user.id,
  });
  const sig = req.headers.get("payment-signature");
  if (sig) headers.set("payment-signature", sig);
  const r = await fetch(`${config.coordinator()}/v1/credits/topup`, {
    method: "POST",
    headers,
    body: await req.text(),
  });
  const out = new Headers({ "content-type": "application/json" });
  for (const k of ["payment-required", "payment-response"]) {
    const v = r.headers.get(k);
    if (v) out.set(k, v);
  }
  return new Response(await r.text(), { status: r.status, headers: out });
}
