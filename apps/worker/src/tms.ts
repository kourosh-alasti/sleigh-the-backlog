import { shipmentSchema, type Shipment, type Workstream } from "@sleigh/workstreams";

export interface Tms {
  load(id: string): Promise<Shipment>;
  publish(
    w: Workstream,
    key: string,
    options: { dispatching: boolean; recovering: boolean },
  ): Promise<void | "insufficient_stock" | "expired" | { appliedAt: number }>;
}

export function tmsGatewayUrl(origin: string, bound = false) {
  const url = new URL(origin);
  if (bound && !url.pathname.replace(/\/$/, "").endsWith("/api"))
    url.pathname = url.pathname.replace(/\/$/, "") + "/tms/api/";
  return url.href;
}

// Vercel does not allow two services to bind to each other, and TMS already
// binds to the worker. So on Vercel the worker calls TMS through the
// deployment's own public address, where /tms/* is routed to the TMS service.
// VERCEL_URL is a bare host name, so add the scheme here.
export function deploymentOrigin(host: string | undefined) {
  if (!host) return undefined;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return (local ? "http://" : "https://") + host;
}

export function tmsServiceOrigin(env: NodeJS.ProcessEnv, hosted: boolean) {
  if (env.TMS_URL) return env.TMS_URL;
  if (!hosted) return undefined;
  // Deployment-specific URLs can require Vercel login even in production.
  // The public production origin already routes /tms to this project's TMS.
  if (env.VERCEL_ENV === "production") {
    const origin = env.APP_ORIGIN ?? deploymentOrigin(env.VERCEL_PROJECT_PRODUCTION_URL);
    if (origin) return origin;
  }
  return deploymentOrigin(env.VERCEL_URL);
}

async function dispatchReceipt(response: Response) {
  if (response.status === 410) return "expired" as const;
  if (!response.ok) throw new Error("Dispatch outcome unknown");
  const receipt = await response.json();
  if (receipt?.applied !== true || !Number.isSafeInteger(receipt.appliedAt))
    throw new Error("Missing TMS application time");
  return { appliedAt: receipt.appliedAt as number };
}

// Gateways must atomically deduplicate Idempotency-Key and reject older
// shipment sequences at the point where they apply the update (see README).
export function httpTms(
  origin: string,
  token: string,
  transport: typeof fetch = fetch,
  extraHeaders: Record<string, string> = {},
): Tms {
  const url = new URL(origin);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  const headers = { ...extraHeaders, Authorization: "Bearer " + token };
  return {
    async load(id) {
      const response = await transport(new URL("shipments/" + encodeURIComponent(id), url), {
        headers,
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      });
      if (!response.ok) throw new Error("TMS lookup failed");
      const shipment = shipmentSchema.parse(await response.json());
      if (shipment.shipmentId !== id) throw new Error("Wrong TMS shipment");
      return shipment;
    },
    async publish(w, key, { dispatching, recovering }) {
      // Never replay an expired dispatch as a write. The gateway must atomically
      // check the key before its deadline and retain the outcome for reconciliation.
      const events = new URL("shipments/" + encodeURIComponent(w.shipmentId) + "/events", url);
      if (dispatching && Date.now() > (w.dispatch?.validUntil ?? 0)) {
        if (!recovering) return "expired";
        const receipt = await transport(new URL(events.href + "/" + encodeURIComponent(key)), {
          headers,
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        });
        return dispatchReceipt(receipt);
      }
      const response = await transport(events, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": key },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          // The pending snapshot retains its original version across retries.
          sequence: w.version,
          status: w.status,
          dispatching,
          plan: w.plan,
          offer: w.offer,
          assignment: w.assignment,
          instructions: w.assignment
            ? {
                pickup: w.manifest.pickup,
                destination: w.manifest.destination,
                requirements: w.manifest.requirements,
              }
            : undefined,
          financials: w.financials,
          dispatch: w.dispatch,
          delivery: w.delivery,
          exception: w.exceptions.at(-1),
          // Texts for the gateway to deliver. It must ignore IDs it has already seen.
          messages: w.messages?.filter((m) => m.direction === "outbound").slice(-50),
        }),
      });
      if (dispatching) return dispatchReceipt(response);
      if (response.status === 409 && (await response.json()).code === "insufficient_stock")
        return "insufficient_stock";
      if (!response.ok) throw new Error("TMS update failed");
    },
  };
}
