import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
const require = createRequire(new URL("../packages/workstreams/package.json", import.meta.url));
const { Client } = require("pg");
const connectionString = process.env.DIRECT_DATABASE_URL ?? process.env.DATABASE_URL;
if (!connectionString) throw new Error("Set DIRECT_DATABASE_URL to apply the services schema");
const client = new Client({ connectionString });
try {
  await client.connect();
  await client.query(
    await readFile(new URL("../migrations/001-services.sql", import.meta.url), "utf8"),
  );
  console.log("Services schema applied. Seed the mock TMS with pnpm db:seed.");
} finally {
  await client.end();
}
