import { Pool } from "pg";

// One pool per server process, kept across hot reloads in development.
const g = globalThis as unknown as { jettPool?: Pool };
export const db = (g.jettPool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 5 }));
