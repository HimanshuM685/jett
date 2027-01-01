import { StrKey } from "@stellar/stellar-sdk";
import { currentUser } from "@/lib/session";
import { accountOf, holds } from "@/lib/wallet";

// For signed-in people: their credit and their account's wallet, or with `address` what that wallet holds
// (a Freighter wallet they are about to pay from).
export async function GET(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "sign in first" }, { status: 401 });
  const address = new URL(req.url).searchParams.get("address");
  if (address !== null) {
    if (!StrKey.isValidEd25519PublicKey(address)) return Response.json({ error: "not a Stellar G... address" }, { status: 400 });
    return Response.json({ wallet: await holds(address) });
  }
  const account = await accountOf(user.id);
  return Response.json({ account, wallet: account.address ? await holds(account.address) : null });
}
