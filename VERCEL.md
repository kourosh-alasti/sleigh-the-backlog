# Vercel deployment

Import the **repository root** as one Vercel project. `vercel.json` defines five Hono services:

| Service          | Public traffic                       | Calls                                                             |
| ---------------- | ------------------------------------ | ----------------------------------------------------------------- |
| `web`            | All paths except `/tms` and `/tms/*` | `worker` via injected `WORKER_URL`                                |
| `tms`            | `/tms` and `/tms/*`                  | `worker` via injected `WORKER_URL`                                |
| `worker`         | Internal only                        | `tms` via the public production origin, with `/tms/api/` appended |
| `tms-events`     | Private queue consumer               | `worker` via injected `WORKER_URL`                                |
| `shipment-steps` | Private queue consumer               | `tms` via the public production origin, with `/tms/api/` appended |

TMS pages under `/tms` are public and need no sign-in: anyone with the URL can create shipments, emit events and reset the mock data. Its gateway and `/tms/simulate` use bearer `TMS_TOKEN`. The web app retains Neon authentication and its operator/viewer allowlists. Bindings provide private reachability; the application tokens still authenticate service calls.

Two private queue subscribers run background work. `tms-events` posts operational events to Board and delivers them to the worker. `shipment-steps` executes one worker transition per message and requeues Factory polling. Each subscriber has its own Hono service and entrypoint, declared as a `queue/v2beta` trigger under that service's `functions` in `vercel.json`: `apps/tms/api/events.ts` consumes `tms-events` and `apps/worker/api/steps.ts` consumes `shipment-steps`. Hono builds only the configured entrypoint; placing an extra file in a web service's `api/` directory does not create another function. A subscriber runs with its service's environment, so `tms-events` reaches the worker through its own `WORKER_URL` binding and `shipment-steps` reaches TMS the same way the worker service does. Neither has a public rewrite.

After repairing a missing consumer, use **Retry pending events** on `/tms/simulator` to republish waiting and deferred events to the current deployment. Queue messages are pinned to their sending deployment, so a new deployment cannot consume the old deployment's messages automatically. Recovery preserves the saved event IDs and skips accepted and rejected events; duplicate delivery is safe.

Vercel rejects two services that bind to each other, and `tms` already binds to `worker`. The worker therefore has no binding to TMS. In production it calls TMS at `$APP_ORIGIN/tms/api/`, falling back to `VERCEL_PROJECT_PRODUCTION_URL` when `APP_ORIGIN` is unset, authenticated with `TMS_TOKEN`. A deployment-specific URL can require Vercel sign-in even when the production domain is public. Other deployments use `https://$VERCEL_URL/tms/api/`. If those URLs use Vercel deployment protection, enable Protection Bypass for Automation on the project; the worker sends the resulting `VERCEL_AUTOMATION_BYPASS_SECRET` with each TMS request.

## Persistent state

Vercel functions use Postgres through `DATABASE_URL`. The migration creates prefixed `tms_*` and `worker_*` tables beside the existing Neon Auth tables. It does not modify Auth tables. TMS transactions serialize inventory reservations, gateway receipts, resets, and shipment-number allocation. Worker transitions use a database lock per shipment, persistent checkpoints, and queue generations to ignore duplicate or stale jobs. An interrupted Factory launch still requires manual reconciliation before retry.

The queue message is published before committing the corresponding database state. Consumers acquire the matching database lock before reading that state. Failed publication rolls back the database change; a published message from a failed transaction cannot advance work.

Apply the schema once to the intended database, using its direct connection URL for migrations:

```sh
pnpm install --frozen-lockfile
# Set DIRECT_DATABASE_URL and DATABASE_URL in .env.local first.
pnpm db:migrate
pnpm db:seed
```

`db:seed` adds the mock TMS fixtures only when the customer table is empty. Local SQLite files are not automatically imported. For a new Vercel project the hosted mock dataset starts fresh; preserve existing SQLite files if their state needs a separate data migration. Standalone `pnpm dev` and demos continue to use SQLite. Set `SLEIGH_POSTGRES=1` to exercise Postgres outside Vercel.

## Environment variables

Set these project variables before starting the services:

- `DATABASE_URL`: the pooled connection URL for runtime traffic.
- `WORKER_TOKEN` and `TMS_TOKEN`: strong shared service tokens. TMS_TOKEN also protects `POST /tms/simulate`, but not the TMS pages.
- `APP_ORIGIN`: the full public origin, also registered as trusted in Neon Auth.
- `NEON_AUTH_BASE_URL`, `NEON_AUTH_COOKIE_SECRET` (32+ characters), `NEON_REALTIME_URL`, and `NEON_REALTIME_SECRET` for the existing authenticated web app.
- `OPERATIONS_OPERATOR_IDS` and/or `OPERATIONS_VIEWER_IDS` to grant shipment access.
- `DEMO_ACCOUNT_EMAIL` and `DEMO_ACCOUNT_PASSWORD` (optional) to show a shared demo login on the sign-in page. Anyone who can reach the page can use it.

**Do not configure `WORKER_URL` or `TMS_URL` in Vercel, local env files used by `vercel dev`, or build settings.** The service binding injects `WORKER_URL` at runtime, for the queue subscribers as well, and the worker derives the TMS address from the production origin or `VERCEL_URL`. A configured `TMS_URL` would override that address. Existing standalone launch scripts may continue to provide explicit URLs outside services mode. `DIRECT_DATABASE_URL` is only needed by the migration command.

Production uses the hosted Vercel Board with Vercel OIDC or the existing `BOARD_TOKEN`/`BOARD_URL` integration. Optional Factory settings remain `FACTORY_API_KEY` and `FACTORY_COMPUTER_ID`. Local `vercel dev` uses an in-memory Board unless a hosted Board or `BOARD_URL` is explicitly configured. It still uses Postgres and durable local queue emulation.

Initialize the team's hosted Board and event schemas once from a logged-in Vercel account before deploying: `VERCEL_ORG_ID=<team-id> pnpm --filter @sleigh/tms board:setup`. A project deployment cannot create the team's first Board or register schemas; runtime startup only reads the existing schemas. Confirm its production deployment has read/post access with `vb grants explain tms-events --project <project> --scope <team>`. Board post failures appear on the TMS event log and queue retries remain pending until setup is corrected.

## Build and test

Vercel runs each service's `build:vercel` script, set as its `buildCommand` in `vercel.json`. That script typechecks without writing compiled server files, and Vercel then bundles the server from the service's `entrypoint` in `src/`. Do not point a `buildCommand` at the plain `build` script: it writes `dist/app.js` (or `dist/main.js`), and when Vercel finds a server file in `dist/` after the build it deploys that folder as it is, without the service's `package.json` or dependencies, so the function fails on start with `Cannot use import statement outside a module`. The web function serves its own browser bundles, styles, and fonts from `dist/public/`, because Vercel does not publish a service's `public/` folder in a multi-service project. `src/assets.ts` locates that folder, and Vercel's file tracing includes it in the function. No service binding is read during a build. The project targets Node.js 24.

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm test
# After pulling project settings with vercel pull --environment=production:
vercel build --prod
pnpm test:vercel-build
# Disposable Postgres database only: applies the schema and seeds fixture data.
SLEIGH_TEST_DATABASE_URL=postgresql://... pnpm test:vercel
```

Run the services, their bindings, and queue subscribers together from the repository root:

```sh
vercel dev
# Without linking a cloud project:
vercel dev --local
```

Use the origin printed by the CLI for `APP_ORIGIN`. Open `/` for the web app and `/tms/simulator` for TMS. Create a demo shipment, confirm it appears in `/operations`, accept the displayed driver offer in TMS, and check that the workflow reaches dispatch. Worker URLs and queue subscribers remain private.

Queue messages retain work for seven days. Monitor failed deliveries and prolonged integration outages in Vercel. The queue retries transient failures; business-level rejections stay visible in the TMS event log. Hosted integration credentials and live queue delivery must be verified against the intended Vercel project before production rollout.
