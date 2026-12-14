import type { Activity, ExecutionEntry } from "@sleigh/workstreams";

export interface Step {
  entry: ExecutionEntry;
  number: number;
  parent?: number;
}

export function inquiries(entries: ExecutionEntry[] = [], phase = "all") {
  const groups = new Map<string, ExecutionEntry[]>();
  for (const entry of entries) {
    if (phase !== "all" && String(entry.phase) !== phase) continue;
    const group = groups.get(entry.inquiryId);
    if (group) group.push(entry);
    else groups.set(entry.inquiryId, [entry]);
  }
  return Array.from(groups.values(), (group) => {
    group.sort((a, b) => a.startedAt - b.startedAt);
    const steps = new Map(group.map((entry, i) => [entry.id, i + 1]));
    return {
      id: group[0].inquiryId,
      phase: group[0].phase,
      startedAt: group[0].startedAt,
      running: group.filter((e) => e.status === "running").length,
      failed: group.filter((e) => e.status === "failed").length,
      steps: group.map<Step>((entry, i) => ({
        entry,
        number: i + 1,
        parent: entry.parentId ? steps.get(entry.parentId) : undefined,
      })),
    };
  }).sort((a, b) => b.startedAt - a.startedAt);
}

export function category(entry: Activity) {
  if (entry.tool.startsWith("factory.")) return "Factory";
  if (entry.boardId) return "Board";
  if (entry.agent === "exceptions") return "Exceptions";
  return "Tools";
}

export function activityFeed(
  events: Activity[],
  entries: ExecutionEntry[] = [],
  tab: string,
  phase: string,
) {
  const matchesPhase = (e: Activity | ExecutionEntry) =>
    phase === "all" || String(e.phase) === phase;
  const calls = entries.filter(
    (e) => matchesPhase(e) && (tab === "All" || (tab === "Tools" && e.kind === "tool")),
  );
  // Prefer the trace in All so the same row gains timing, results and Board provenance as it runs.
  // Older failed traces can share a receipt with a different Board message.
  const mirrored = new Map(calls.map((e) => [e.boardId, e.summary]));
  const visible = events.filter((e) => {
    if (!matchesPhase(e)) return false;
    if (tab === "All") return !e.boardId || mirrored.get(e.boardId) !== e.result;
    return category(e) === tab || (tab === "Exceptions" && e.agent === "exceptions");
  });
  const at = (e: Activity | ExecutionEntry) => ("at" in e ? e.at : e.startedAt);
  return [...visible, ...calls].sort((a, b) => at(b) - at(a));
}
