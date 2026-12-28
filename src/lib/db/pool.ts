import { Pool } from "pg";

// One pg Pool per server instance. DATABASE_URL must be Neon's *pooled*
// connection string (host contains "-pooler") so many short-lived Vercel
// function instances share PgBouncer instead of opening direct connections.
// SERVER ONLY — never import from client components.
const globalForPool = globalThis as unknown as { __mohjaewPgPool?: Pool };

export function dbPool(): Pool {
  if (!globalForPool.__mohjaewPgPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Missing required env var: DATABASE_URL");
    globalForPool.__mohjaewPgPool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 10_000,
      // Neon computes scale to zero after 5 idle minutes on the Free plan;
      // the first query after that waits for the compute to wake up.
      connectionTimeoutMillis: 15_000,
    });
  }
  return globalForPool.__mohjaewPgPool;
}
