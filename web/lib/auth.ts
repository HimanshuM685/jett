import { createNeonAuth } from "@neon/auth/next/server";

type Auth = ReturnType<typeof createNeonAuth>;
let instance: Auth | undefined;

export function isAuthConfigured(): boolean {
  return Boolean(process.env.NEON_AUTH_BASE_URL && process.env.NEON_AUTH_COOKIE_SECRET);
}

/** Created on first use, so `next build` runs without the auth settings. */
export function auth(): Auth {
  if (!isAuthConfigured()) {
    throw new Error("set NEON_AUTH_BASE_URL and NEON_AUTH_COOKIE_SECRET (see .env.example)");
  }
  return (instance ??= createNeonAuth({
    baseUrl: process.env.NEON_AUTH_BASE_URL!,
    cookies: { secret: process.env.NEON_AUTH_COOKIE_SECRET! },
  }));
}
