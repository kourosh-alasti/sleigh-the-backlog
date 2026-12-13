import type { Phase, PhaseId, Workstream } from "@sleigh/workstreams";

function phase(
  id: PhaseId,
  name: string,
  dependsOn: PhaseId[],
  agents: Record<string, string[]>,
): Phase {
  return {
    id,
    name,
    dependsOn,
    status: id === 1 ? "running" : id === 5 ? "blocked" : "pending",
    tasks: Object.entries(agents).flatMap(([agent, names]) =>
      names.map((name) => ({ name, agent, status: "pending" as const })),
    ),
  };
}

export function timeline(): Phase[] {
  return [
    phase(1, "Intake and validation", [], {
      intake: [
        "Retrieve TMS snapshot",
        "Validate addresses",
        "Verify customer requirements",
        "Check documentation",
        "Validate delivery windows",
        "Check duplicate shipments",
        "Request missing information",
      ],
    }),
    phase(2, "Operational planning", [1], {
      inventory: ["Check warehouse availability", "Reserve SKU quantities"],
      freight: ["Measure pallets", "Calculate volume", "Calculate weight"],
      equipment: ["Select trailer", "Check capacity"],
      routing: ["Calculate route mileage", "Estimate travel time"],
      scheduling: ["Check pickup appointment", "Check destination availability", "Validate ETA"],
    }),
    phase(3, "Financial analysis", [2], {
      finance: [
        "Estimate fuel",
        "Calculate driver compensation",
        "Estimate tolls",
        "Calculate deadhead",
        "Estimate handling",
        "Add accessorial charges",
        "Calculate gross profit",
        "Compare margin to policy",
      ],
    }),
    phase(4, "Driver coordination", [2], {
      driver: [
        "Find available drivers",
        "Rank by proximity",
        "Check remaining hours",
        "Verify equipment",
        "Contact preferred driver",
        "Confirm compensation",
        "Collect driver response",
        "Evaluate alternatives",
        "Send instructions",
      ],
    }),
    phase(5, "Dispatch readiness", [3, 4], {
      coordinator: [
        "Inventory reserved",
        "Pallet measurements verified",
        "Trailer capacity confirmed",
        "Driver confirmed",
        "Delivery window achievable",
        "Profitability threshold satisfied",
        "Documents collected",
        "Authorize dispatch",
      ],
    }),
    phase(6, "In-transit monitoring", [5], { monitor: ["Monitor shipment until delivery"] }),
    phase(7, "Delivery and reconciliation", [6], {
      reconciliation: [
        "Confirm delivery",
        "Collect proof",
        "Verify quantities",
        "Identify damage and shortages",
        "Reconcile expenses",
        "Calculate additional charges",
        "Prepare invoice",
        "Prepare settlement",
        "Close TMS record",
        "Generate summary",
      ],
    }),
  ];
}

export function enter(w: Workstream, id: PhaseId) {
  const phase = w.phases[id - 1];
  if (phase.dependsOn.some((dep) => w.phases[dep - 1].status !== "completed"))
    throw new Error("Incomplete dependencies");
  phase.startedAt ??= Date.now();
  phase.status = "running";
}

export function record(
  w: Workstream,
  id: PhaseId,
  index: number,
  result: string,
  status: Phase["tasks"][number]["status"] = "completed",
) {
  const task = w.phases[id - 1].tasks[index];
  task.status = status;
  task.result = result;
  w.activity.push({ phase: id, at: Date.now(), agent: task.agent, tool: task.name, result });
}

export function finish(w: Workstream, id: PhaseId, artifact: keyof Workstream) {
  const phase = w.phases[id - 1];
  if (phase.tasks.some((task) => task.status !== "completed")) throw new Error("Unfinished tasks");
  phase.completedAt = Date.now();
  phase.status = "completed";
  phase.artifact = artifact;
}
