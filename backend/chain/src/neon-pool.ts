import { Pool } from "pg";
import { attachDatabasePool } from "@vercel/functions";
import type { NeonSessionDatabase, NeonSessionTransaction } from "./neon-session-store.ts";

/** Server-only pooled Postgres access. No connection is opened at import time. */
export function createNeonDatabase(connectionString: string): NeonSessionDatabase {
  if (!connectionString || !/^postgres(?:ql)?:\/\//.test(connectionString)) {
    throw new TypeError("Neon database connection is not configured");
  }
  const pool = new Pool({ connectionString, max: 4, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 5_000 });
  attachDatabasePool(pool);
  return {
    async transaction<T>(work: (transaction: NeonSessionTransaction) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx: NeonSessionTransaction = {
          async query<Row>(sql: string, parameters: readonly unknown[] = []) {
            const result = await client.query(sql, [...parameters]);
            return { rows: result.rows as Row[] };
          },
        };
        const result = await work(tx);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* Preserve the original failure. */ }
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
