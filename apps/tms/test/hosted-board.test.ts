import assert from "node:assert/strict";
import test from "node:test";

process.env.VERCEL = "1";
process.env.VERCEL_ENV = "production";
process.env.DATABASE_URL = "postgresql://unused@127.0.0.1:1/unused";
delete process.env.BOARD_URL;
const { team, startBoard } = await import("../src/board.ts");
const { closeDb } = await import("../src/db.ts");

test("hosted startup reads provisioned schemas and retries failed reads without creating them", async (t) => {
  t.after(closeDb);
  const reads: string[] = [];
  let unavailable = true;
  t.mock.method(team, "schema", async (id: string) => {
    reads.push(id);
    if (unavailable) throw new Error("Board unavailable");
    return { schema: { id } };
  });
  t.mock.method(team, "createSchema", () => assert.fail("Deployments must not register schemas"));
  await assert.rejects(startBoard(), /Board unavailable/);
  unavailable = false;
  await startBoard();
  await startBoard();
  assert.deepEqual(reads, ["tms-event@1", "tms-message@1", "tms-event@1", "tms-message@1"]);
});
