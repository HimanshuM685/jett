import { createNeonAuth } from "@neon/auth/next/server";

type Auth = ReturnType<typeof createNeonAuth>;
let instance: Auth | undefined;

/** Created on first use, so `next build` runs without the auth settings. */
export function auth(): Auth {
  return (instance ??= createNeonAuth({
    baseUrl: process.env.NEON_AUTH_BASE_URL!,
    cookies: { secret: process.env.NEON_AUTH_COOKIE_SECRET! },
  }));
}
