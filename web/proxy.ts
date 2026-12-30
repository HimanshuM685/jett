import { NextResponse, type NextRequest } from "next/server";
import { auth, isAuthConfigured } from "@/lib/auth";
import { COOKIE, sessionAddress } from "@/lib/wallet-session";

const PUBLIC_ROUTES = ["/", "/signin", "/contributors", "/models", "/docs", "/chats", "/api/chats", "/api/wallet", "/api/auth"];
const PROTECTED_ROUTES = ["/dashboard", "/contribute", "/api/topup"];

function matches(pathname: string, routes: string[]): boolean {
  return routes.some((route) => pathname === route || (route !== "/" && pathname.startsWith(`${route}/`)));
}

// Signed in with a wallet: let it through. Otherwise Neon Auth checks the Google session,
// finishes a Google sign-in when it lands, and sends strangers to /signin except on these pages.
// When Neon Auth isn't configured locally, only protected routes redirect.
// The chat pages and API check for themselves: they bring people back to their question, or answer 401.
export default function proxy(req: NextRequest) {
  if (sessionAddress(req.cookies.get(COOKIE)?.value)) return NextResponse.next();
  if (!isAuthConfigured()) {
    if (matches(req.nextUrl.pathname, PROTECTED_ROUTES)) {
      return NextResponse.redirect(new URL("/signin", req.url));
    }
    return NextResponse.next();
  }
  return auth().middleware({
    loginUrl: "/signin",
    publicRoutes: PUBLIC_ROUTES.filter((route) => route !== "/api/auth"),
  })(req);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|ico|webp)$).*)"],
};
