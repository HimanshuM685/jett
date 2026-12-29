import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { COOKIE, sessionAddress } from "@/lib/wallet-session";

// Signed in with a wallet: let it through. Otherwise Neon Auth checks the Google session,
// finishes a Google sign-in when it lands, and sends strangers to /signin except on these pages.
// The chat pages and API check for themselves: they bring people back to their question, or answer 401.
export default function proxy(req: NextRequest) {
  if (sessionAddress(req.cookies.get(COOKIE)?.value)) return NextResponse.next();
  return auth().middleware({
    loginUrl: "/signin",
    publicRoutes: ["/", "/signin", "/contributors", "/models", "/docs", "/chats", "/api/chats", "/api/wallet"],
  })(req);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|ico|webp)$).*)"],
};
