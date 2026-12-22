import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema";

type AppDb = PostgresJsDatabase<typeof schema>;

const globalForDb = globalThis as unknown as {
  __twiggyPgClient?: Sql;
  __twiggyDb?: AppDb;
};

export function getDb(): AppDb {
  if (globalForDb.__twiggyDb) return globalForDb.__twiggyDb;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set");
  }

  // prepare: false is required for Supabase Transaction Pooler (PgBouncer port 6543).
  // Bounded pool + short idle_timeout prevents ECONNRESET / pool exhaustion under bursts.
  const client = postgres(connectionString, {
    prepare: false,
    max: 5,
    idle_timeout: 20,
    max_lifetime: 300,
    connect_timeout: 15,
  });
  const instance = drizzle(client, { schema });

  globalForDb.__twiggyPgClient = client;
  globalForDb.__twiggyDb = instance;
  return instance;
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
  if (globalForDb.__twiggyPgClient) {
    const client = globalForDb.__twiggyPgClient;
    globalForDb.__twiggyPgClient = undefined;
    globalForDb.__twiggyDb = undefined;
    await client.end();
  }
}
