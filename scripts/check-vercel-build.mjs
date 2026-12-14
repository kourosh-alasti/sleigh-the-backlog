import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const output = resolve(process.argv[2] ?? ".vercel/output");
const config = JSON.parse(await readFile(join(output, "config.json"), "utf8"));
for (const service of ["tms", "worker", "web", "tms-events", "shipment-steps"])
  assert.ok(
    config.services.some((entry) => entry.name === service),
    `Missing deployed service: ${service}`,
  );

for (const topic of ["tms-events", "shipment-steps"]) {
  const functions = join(output, "services", topic, "functions");
  const consumers = [];
  for (const name of await readdir(functions)) {
    if (!name.endsWith(".func")) continue;
    const root = join(functions, name);
    const fn = JSON.parse(await readFile(join(root, ".vc-config.json"), "utf8"));
    if (
      fn.triggers?.some((trigger) => trigger.type === "queue/v2beta" && trigger.topic === topic)
    ) {
      await access(join(root, fn.handler));
      consumers.push(name);
    }
  }
  assert.equal(consumers.length, 1, `Expected one built consumer for ${topic}`);
  assert.ok(
    !config.routes.some((route) => route.destination?.service === topic),
    `${topic} must stay private`,
  );
  console.log(`Verified private ${topic} consumer: ${consumers[0]}`);
}
