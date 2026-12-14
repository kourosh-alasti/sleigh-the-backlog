import assert from "node:assert/strict";
import { test } from "node:test";
import { demoAccount } from "../src/demo-account.ts";
import { signInView } from "../src/views.ts";

test("offers the demo account only when configured, without exposing its credentials", async () => {
  delete process.env.DEMO_ACCOUNT_EMAIL;
  delete process.env.DEMO_ACCOUNT_PASSWORD;
  assert.doesNotMatch(String(await signInView()), /action="\/sign-in\/demo"/);

  process.env.DEMO_ACCOUNT_EMAIL = "demo@example.com";
  assert.equal(demoAccount(), undefined);
  assert.doesNotMatch(String(await signInView()), /action="\/sign-in\/demo"/);

  process.env.DEMO_ACCOUNT_PASSWORD = "demo-password";
  const page = String(await signInView());
  assert.match(page, /action="\/sign-in\/demo"/);
  assert.match(page, /Sign in with demo account/);
  assert.doesNotMatch(page, /demo@example\.com|demo-password/);
});
