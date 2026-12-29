import { newChallenge } from "@/lib/wallet-session";

// The message a wallet signs to sign in. Stateless: the nonce proves this server made it.
export async function GET(req: Request) {
  const address = new URL(req.url).searchParams.get("address") ?? "";
  try {
    return Response.json(newChallenge(req.headers.get("host") ?? "", address));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 400 });
  }
}
