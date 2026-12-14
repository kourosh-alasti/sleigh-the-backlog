import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { workerClient } from "@sleigh/workstreams";
import { assets } from "../src/assets.ts";
import { operations } from "../src/operations.ts";

test("the server serves every browser asset itself, with its content type", async () => {
  execFileSync(process.execPath, ["build.mjs"], { cwd: new URL("..", import.meta.url) });
  const app = operations(workerClient("http://worker.invalid"), async () => undefined);
  for (const [file, type] of [
    ["style.css", /^text\/css/],
    ["main.js", /^text\/javascript/],
    ["geist-latin-wght-normal.woff2", /^font\/woff2/],
  ] as const) {
    const response = await app.request("/assets/" + file);
    assert.equal(response.status, 200, file);
    assert.match(response.headers.get("content-type") ?? "", type);
  }
  assert.match(await readFile(join(assets, "client.js"), "utf8"), /profile\/live/);
});
