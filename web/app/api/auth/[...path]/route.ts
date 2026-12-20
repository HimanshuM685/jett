import type { NextRequest } from "next/server";
import { auth } from "@/lib/auth";

type Ctx = { params: Promise<{ path: string[] }> };
const forward = (m: "GET" | "POST" | "PUT" | "DELETE" | "PATCH") => (req: NextRequest, ctx: Ctx) =>
  auth().handler()[m](req, ctx);

export const GET = forward("GET");
export const POST = forward("POST");
export const PUT = forward("PUT");
export const DELETE = forward("DELETE");
export const PATCH = forward("PATCH");
