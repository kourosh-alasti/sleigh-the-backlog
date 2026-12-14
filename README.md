# Sleigh the Backlog

The Turborepo app lives in `apps/web`. It uses Hono on Node.js and compiles with TypeScript 7.

## Operations platform

For a local walkthrough with Node 24.18+ and pnpm, run `pnpm install --frozen-lockfile` then `pnpm demo`. Open [the demo](http://127.0.0.1:3000/operations). It binds to loopback and uses a separate in-memory worker and local Board. It doesn't load Neon or hosted integration credentials. Restart to reset the nine sample shipments. The intentional Board failure for SHP-10485 exercises retry.

- Open **SHP-10488** to inspect the seven phases and Board posts. Drag the separators or use the arrow keys with a separator focused. On narrow screens, switch panels with tabs.
- Review the detour from the shipment or **Approvals**. Approving adds $125 and 65 minutes. Watch the updated estimate and exception history in another tab. SHP-10487 demonstrates a margin hold.
- Open **SHP-10489** and the **Messages** tab. The driver’s text about being stuck for two hours was read as a 120-minute delay, which raised the exception waiting for approval. Approve it to see the customer’s revised ETA. SHP-10482 shows a 20-minute delay applied within policy.
- Use **Cmd/Ctrl + K** to jump to a shipment or the inbox. The dashboard groups running, driver-pending and in-transit loads as active. Blocked includes approvals and holds requiring corrected source data.

### Connect the authenticated app

Follow the Neon setup below. Sign in, copy the account ID from `/account`, then set `OPERATIONS_OPERATOR_IDS` for users who can approve, reject and retry, or `OPERATIONS_VIEWER_IDS` for read-only users. Both are comma-separated Neon user IDs. Access covers **every shipment on the connected worker**. Unlisted accounts retain only the account page. Decisions record the session user ID.

To offer **Sign in with demo account** on the sign-in page, create a dedicated account at `/sign-up`, then set `DEMO_ACCOUNT_EMAIL` and `DEMO_ACCOUNT_PASSWORD`. Anyone who can reach the page can use it, so prefer adding its ID to `OPERATIONS_VIEWER_IDS`. Without both variables the button is hidden.

Web retries never accept Factory session IDs. After an interrupted Factory launch, first check whether a session already exists. If it does, a worker administrator must verify it belongs to the shipment and attach it through the [private worker API](apps/worker/README.md#events-and-decisions). A web retry of the launch creates a new session.

Set `WORKER_URL` (default `http://127.0.0.1:3100`) and the same `WORKER_TOKEN` as the worker. Keep the worker private. Start the current worker and web app together with `pnpm dev`, or start their built services separately. The web app needs the expanded list summaries from this worker version. Sign in to open `/operations`. The app proxies snapshots and live events through Hono. Board messages and optional Factory reviews come from the worker's activity history. The mock TMS remains the source of shipment and driver events.

## Deploy on Vercel

See [the deployment guide](VERCEL.md) for the three-service project, runtime bindings, Postgres migration, queue subscribers, required environment variables, and `vercel dev` workflow.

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
