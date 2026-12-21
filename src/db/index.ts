import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema";

type AppDb = PostgresJsDatabase<typeof schema>;

let cachedClient: Sql | null = null;
let cachedDb: AppDb | null = null;

export function getDb(): AppDb {
  if (cachedDb) return cachedDb;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set");
  }

  // prepare: false is required for Supabase Transaction Pooler (PgBouncer port 6543).
  cachedClient = postgres(connectionString, { prepare: false });
  cachedDb = drizzle(cachedClient, { schema });
  return cachedDb;
}

// Lazy proxy so Next.js build never fails when DATABASE_URL is absent at build time.
export const db: AppDb = new Proxy({} as AppDb, {
  get(_target, prop) {
    const instance = getDb();
    const value = Reflect.get(instance, prop, instance);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

export async function closeDb(): Promise<void> {
  if (cachedClient) {
    const client = cachedClient;
    cachedClient = null;
    cachedDb = null;
    await client.end();
  }
}
