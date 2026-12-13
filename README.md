# Sleigh the Backlog

The Turborepo app lives in `apps/web`. It uses Hono on Node.js and compiles with TypeScript 7.

## Run locally

1. Install dependencies with `pnpm install`.
2. From the repo root, run `neon deploy` with the intended project and branch linked. Neon writes the service credentials to `.env.local`, or to `.env` if that file exists.
3. Add a `NEON_AUTH_COOKIE_SECRET` of at least 32 characters to the same file if it does not already have one. Generate a secret with `openssl rand -hex 32`. Do not commit either env file.
4. Run `npm run build` and `npm start`, then open `http://localhost:3000`. Use `pnpm dev` for watch mode.

Set `APP_ORIGIN` to the app's public origin and configure that origin as trusted in Neon Auth when hosting the app. Set `HOST` if the app needs to listen beyond its default loopback address.

## Check the integration

Create an account and open the account page in two tabs. Change the display name in one tab. The second tab should show the update without a reload, and both tabs should show the new name after reloading.

- **Auth** uses the Neon SDK to handle email/password sign-in, sign-out, and session cookies.
- **Postgres** uses Neon's serverless HTTP driver for parameterized reads of the signed-in user's profile.
- **Realtime** uses a server-side Neon subscription scoped to that user's profile. The browser receives updates over a same-origin event stream and never receives the database URL or Realtime secret.

The app requires no custom database migrations.

## Shipment worker

Run `pnpm --filter @sleigh/worker dev` and, in a second terminal, `pnpm --filter @sleigh/worker demo`.
The [worker guide](apps/worker/README.md) covers the seven phases, shared TypeScript client, live streams, approval events, and optional Factory, Board and TMS connections. The standalone demo needs no web or Neon setup.
