import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { workerClient } from "@sleigh/workstreams";
import { demoAccount } from "./demo-account.ts";
import { accessFor, operations } from "./operations.ts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { contextStorage } from "hono/context-storage";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { streamSSE } from "hono/streaming";
import { auth, closeRealtime, origin, port, readProfileName, subscribeToProfile } from "./neon.ts";
import { accountView, signInView, signUpView } from "./views.ts";

const app = new Hono();
app.use(contextStorage());
app.use(
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
    },
  }),
);
app.use(csrf({ origin }));
app.use(bodyLimit({ maxSize: 4096 }));
app.use(async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});

async function currentUser() {
  const { data, error } = await auth.getSession({ query: { disableCookieCache: true } });
  if (error && error.status !== 401) throw new Error("Neon Auth could not read the session");
  return data?.user;
}

const client = workerClient(
  process.env.WORKER_URL ?? "http://127.0.0.1:" + (process.env.WORKER_PORT ?? 3100),
  process.env.WORKER_TOKEN,
);
app.route("/operations", operations(client, currentUser));
app.get("/", async (c) => {
  const user = await currentUser();
  if (!user) return c.html(await signInView());
  return c.redirect(accessFor(user) ? "/operations" : "/account");
});
app.get("/sign-up", (c) => c.html(signUpView()));

app.post("/sign-up", async (c) => {
  const { email, password, name } = await c.req.parseBody();
  if (typeof email !== "string" || typeof password !== "string" || !validName(name)) {
    return c.html(await signUpView("Enter a name, email, and password."), 400);
  }
  const { data, error } = await auth.signUp.email({ email, password, name: name.trim() });
  if (error)
    return c.html(
      await signUpView("Could not create the account. Check your details and try again."),
      400,
    );
  if (!data?.token) {
    return c.html(
      await signInView(
        undefined,
        "Account created. Check your email if verification is required, then sign in.",
      ),
    );
  }
  return c.redirect("/", 303);
});

app.post("/sign-in", async (c) => {
  const { email, password } = await c.req.parseBody();
  if (typeof email !== "string" || typeof password !== "string") {
    return c.html(await signInView("Enter your email and password."), 400);
  }
  const { error } = await auth.signIn.email({ email, password });
  if (error) {
    if (error.status === 401)
      return c.html(await signInView("Email or password is incorrect."), 401);
    if (error.status === 403)
      return c.html(await signInView("Check whether you need to verify your email."), 403);
    return c.html(await signInView("Sign-in failed. Please try again."), 400);
  }
  return c.redirect("/", 303);
});

app.post("/sign-in/demo", async (c) => {
  const account = demoAccount();
  if (!account) return c.notFound();
  const { error } = await auth.signIn.email(account);
  if (error) {
    console.error(`Demo sign-in failed (${error.status})`);
    return c.html(
      await signInView("The demo account is unavailable. Please try again later."),
      503,
    );
  }
  return c.redirect("/", 303);
});

app.post("/sign-out", async (c) => {
  const { error } = await auth.signOut();
  return error ? c.text("Could not sign out. Please try again.", 503) : c.redirect("/", 303);
});

app.get("/account", async (c) => {
  const user = await currentUser();
  if (!user) return c.redirect("/");
  const name = await readProfileName(user.id);
  return name === null
    ? c.text("Account not found.", 404)
    : c.html(await accountView(name, user.id, !!accessFor(user)));
});

function validName(name: unknown): name is string {
  return typeof name === "string" && name.trim().length > 0 && name.trim().length <= 80;
}

app.post("/profile", async (c) => {
  const user = await currentUser();
  if (!user) return c.text("Sign in first.", 401);
  const { name } = await c.req.parseBody();
  if (!validName(name)) {
    return c.html(
      await accountView(
        user.name,
        user.id,
        !!accessFor(user),
        "Enter a name with 1 to 80 characters.",
      ),
      400,
    );
  }
  const { error } = await auth.updateUser({ name: name.trim() });
  if (error)
    return c.html(
      await accountView(user.name, user.id, !!accessFor(user), "Could not save your name."),
      503,
    );
  return c.redirect("/account", 303);
});

app.get("/profile/live", async (c) => {
  const user = await currentUser();
  if (!user) return c.text("Sign in first.", 401);

  return streamSSE(c, async (stream) => {
    const subscription = await subscribeToProfile(user.id);
    if (stream.aborted) {
      subscription.unsubscribe();
      return;
    }

    let previous = "";
    function publish() {
      if (stream.aborted) return;
      const state = subscription.getSnapshot();
      const data = JSON.stringify({ status: state.status, name: state.data?.[0]?.name });
      if (data === previous) return;
      previous = data;
      if (state.status === "error") console.error(`Neon Realtime failed (${state.error.code})`);
      void stream.writeSSE({ event: "profile", data });
    }

    const stopChange = subscription.onChange(publish);
    const stopState = subscription.onStateChange(publish);
    try {
      publish();
      await new Promise<void>((resolve) => {
        // Reconnecting forces a fresh Auth check rather than holding a session open indefinitely.
        const timeout = setTimeout(resolve, 60_000);
        stream.onAbort(() => {
          clearTimeout(timeout);
          resolve();
        });
      });
    } finally {
      stopChange();
      stopState();
      subscription.unsubscribe();
    }
  });
});

app.get("/client.js", async (c) => {
  c.header("Content-Type", "text/javascript; charset=utf-8");
  const asset = import.meta.url.endsWith(".ts") ? "./client.ts" : "./client.js";
  return c.body(await readFile(new URL(asset, import.meta.url), "utf8"));
});

app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  console.error(`${c.req.method} ${c.req.path} failed (${error.name})`);
  return c.text("Service unavailable. Please try again.", 503);
});

export default app;

if (process.env.VERCEL !== "1") {
  const server = serve(
    { fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" },
    () => {
      console.log(`Sleigh the Backlog listening on ${origin}`);
    },
  );

  function shutdown() {
    closeRealtime();
    server.close();
    if ("closeAllConnections" in server) server.closeAllConnections();
  }

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
