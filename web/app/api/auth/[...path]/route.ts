import type { NextRequest } from "next/server";
import { auth, isAuthConfigured } from "@/lib/auth";

type Ctx = { params: Promise<{ path: string[] }> };
const forward = (m: "GET" | "POST" | "PUT" | "DELETE" | "PATCH") => (req: NextRequest, ctx: Ctx) => {
  if (!isAuthConfigured()) {
    return Response.json(
      { error: "Google sign-in is not configured on this server (set NEON_AUTH_BASE_URL and NEON_AUTH_COOKIE_SECRET)." },
      { status: 503 },
    );
  }
  return auth().handler()[m](req, ctx);
};

export const GET = forward("GET");
export const POST = forward("POST");
export const PUT = forward("PUT");
export const DELETE = forward("DELETE");
export const PATCH = forward("PATCH");
