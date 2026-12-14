import { html } from "hono/html";
import { demoAccount } from "./demo-account.ts";

function layout(title: string, content: ReturnType<typeof html>) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · Sleigh the Backlog</title>
        <style>
          :root {
            font:
              1rem/1.5 system-ui,
              sans-serif;
            color: #192e2a;
            background: #f1f6f3;
          }
          body {
            margin: 0;
            padding: clamp(1.25rem, 8vw, 5rem) 1rem;
          }
          main {
            max-width: 28rem;
            margin-inline: auto;
            padding: clamp(1.25rem, 5vw, 2rem);
            background: #fff;
            border: 1px solid #d5e0da;
            border-radius: 1rem;
          }
          h1 {
            margin: 0;
            text-wrap: balance;
            overflow-wrap: anywhere;
          }
          p {
            text-wrap: pretty;
            overflow-wrap: anywhere;
          }
          .brand {
            margin-block: 0 0.5rem;
            font-size: 0.875rem;
            font-weight: 600;
            color: #40665c;
          }
          form {
            display: grid;
            gap: 0.75rem;
            margin-block: 1.25rem;
          }
          label {
            display: grid;
            gap: 0.25rem;
          }
          input,
          button {
            box-sizing: border-box;
            min-height: 2.75rem;
            min-width: 0;
            border-radius: 0.5rem;
            padding: 0.5rem 0.75rem;
            border: 1px solid #8a9e95;
            font: inherit;
          }
          button {
            background: #174e41;
            border-color: #174e41;
            color: white;
            cursor: pointer;
          }
          button:hover {
            background: #103c32;
          }
          button.secondary {
            background: #fff;
            color: #174e41;
          }
          button.secondary:hover {
            background: #f1f6f3;
          }
          :focus-visible {
            outline: 2px solid #185db5;
            outline-offset: 3px;
          }
          a {
            color: #174e41;
          }
          [role="alert"] {
            color: #9b2c20;
          }
        </style>
      </head>
      <body>
        <main>
          <p class="brand">Sleigh the Backlog</p>
          <h1>${title}</h1>
          ${content}
        </main>
      </body>
    </html>`;
}

export function signInView(message?: string, notice?: string) {
  return layout(
    "Sign in",
    html`${message ? html`<p role="alert">${message}</p>` : ""}
      ${notice ? html`<p role="status">${notice}</p>` : ""}
      <form method="post" action="/sign-in">
        <label>Email <input type="email" name="email" autocomplete="email" required /></label>
        <label
          >Password <input type="password" name="password" autocomplete="current-password" required
        /></label>
        <button type="submit">Sign in</button>
      </form>
      ${
        demoAccount()
          ? html`<form method="post" action="/sign-in/demo">
              <button type="submit" class="secondary">Sign in with demo account</button>
            </form>`
          : ""
      }
      <p>New here? <a href="/sign-up">Create an account</a></p>`,
  );
}

export function signUpView(message?: string) {
  return layout(
    "Create an account",
    html`${message ? html`<p role="alert">${message}</p>` : ""}
      <form method="post" action="/sign-up">
        <label
          >Display name <input name="name" maxlength="80" autocomplete="nickname" required
        /></label>
        <label>Email <input type="email" name="email" autocomplete="email" required /></label>
        <label
          >Password
          <input type="password" name="password" minlength="8" autocomplete="new-password" required
        /></label>
        <button type="submit">Create account</button>
      </form>
      <p>Already have an account? <a href="/">Sign in</a></p>`,
  );
}

export function accountView(name: string, id: string, access: boolean, message?: string) {
  return layout(
    "Your account",
    html`${access ? html`<p><a href="/operations">Open operations</a></p>` : ""}
      <p>Account ID <code>${id}</code></p>
      <p>Display name: <strong id="profile-name">${name}</strong></p>
      <p id="live-status" role="status">Connecting to live updates…</p>
      ${message ? html`<p role="alert">${message}</p>` : ""}
      <form method="post" action="/profile">
        <label
          >New display name <input name="name" maxlength="80" autocomplete="nickname" required
        /></label>
        <button type="submit">Save display name</button>
      </form>
      <form method="post" action="/sign-out"><button type="submit">Sign out</button></form>
      <script type="module" src="/client.js"></script>`,
  );
}
