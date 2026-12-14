import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { attachDatabasePool } from "@vercel/functions";
import { Pool, types, type PoolClient } from "pg";

// All integer columns contain safe JavaScript integers, including epoch milliseconds.
types.setTypeParser(20, Number);
export const serverless = process.env.VERCEL === "1";
export const postgres = serverless || process.env.SLEIGH_POSTGRES === "1";
type Param = string | number | null;

export class DatabaseBusy extends Error {}

export class Database {
  private sqlite?: DatabaseSync;
  private pool?: Pool;
  private lockPool?: Pool;
  private locks = new Map<string, Promise<void>>();
  private context = new AsyncLocalStorage<PoolClient | true>();
  private pending: Promise<unknown> = Promise.resolve();
  private namespace: "tms" | "worker";

  constructor(namespace: "tms" | "worker", path: string, schema: string) {
    this.namespace = namespace;
    if (postgres) {
      if (!process.env.DATABASE_URL)
        throw new Error("Set DATABASE_URL for persistent service state");
      this.pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
      // Lock holders must never consume the connections needed to commit
      // their checkpoints. Bound each pool independently.
      this.lockPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
      attachDatabasePool(this.pool);
      attachDatabasePool(this.lockPool);
    } else {
      if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
      this.sqlite = new DatabaseSync(path);
      this.sqlite.exec(schema);
    }
  }

  private sql(sql: string) {
    let index = 0;
    return (
      sql
        .replace(/\?/g, () => "$" + ++index)
        .replace(/\b(FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)/gi, (_, op, table) =>
          table.toUpperCase() === "SET" ? `${op} ${table}` : `${op} ${this.namespace}_${table}`,
        )
        .replace(/INSERT OR IGNORE INTO/i, "INSERT INTO") +
      (/INSERT OR IGNORE/i.test(sql) ? " ON CONFLICT DO NOTHING" : "")
    );
  }

  async all<T>(sql: string, ...params: Param[]): Promise<T[]> {
    if (this.sqlite) return this.sqlite.prepare(sql).all(...params) as T[];
    const current = this.context.getStore();
    const connection = current && current !== true ? current : this.pool!;
    return (await connection.query(this.sql(sql), params)).rows as T[];
  }
  async get<T>(sql: string, ...params: Param[]): Promise<T | undefined> {
    return (await this.all<T>(sql, ...params))[0];
  }
  async run(sql: string, ...params: Param[]) {
    if (this.sqlite) return this.sqlite.prepare(sql).run(...params);
    const current = this.context.getStore();
    const connection = current && current !== true ? current : this.pool!;
    const result = await connection.query(this.sql(sql), params);
    return { changes: result.rowCount ?? 0 };
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.context.getStore()) return work();
    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        // The mock TMS shares fleet inventory and a shipment counter.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [this.namespace]);
        const result = await this.context.run(client, work);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    const pending = this.pending.then(async () => {
      this.sqlite!.exec("BEGIN IMMEDIATE");
      try {
        const result = await this.context.run(true, work);
        this.sqlite!.exec("COMMIT");
        return result;
      } catch (error) {
        this.sqlite!.exec("ROLLBACK");
        throw error;
      }
    });
    this.pending = pending.catch(() => {});
    return pending;
  }

  // Keep the lock in a separate transaction: step checkpoints must commit
  // before invoking external systems, even if the function later crashes.
  async lock<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (!this.lockPool) {
      const previous = this.locks.get(key);
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.locks.set(key, current);
      await previous;
      try {
        return await work();
      } finally {
        release();
        if (this.locks.get(key) === current) this.locks.delete(key);
      }
    }
    const client = await this.lockPool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
        [this.namespace + ":" + key],
      );
      if (!rows[0].locked) throw new DatabaseBusy("Shipment changed or busy; retry this job");
      return await work();
    } finally {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  }
  async close() {
    this.sqlite?.close();
    await Promise.all([this.pool?.end(), this.lockPool?.end()]);
  }
}
