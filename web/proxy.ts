import type { NextRequest } from "next/server";
import { auth } from "@/lib/auth";

export default function proxy(req: NextRequest) {
  return auth().middleware({
    loginUrl: "/signin",
    publicRoutes: ["/", "/signin", "/contributors"],
  })(req);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
