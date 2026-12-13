import { createHash } from "node:crypto";
import type { board } from "@vercel/board";
import { investigationSchema, type ExecutionEntry, type Workstream } from "@sleigh/workstreams";
import type { Operation } from "./collaboration.ts";

const roles = new Set([
  "coordinator",
  ...investigationSchema.shape.findings.element.shape.specialist.options,
]);

function parentOf(w: Workstream, entry: ExecutionEntry) {
  const parent = w.execution?.find((e) => e.id === entry.parentId);
  const target = entry.target ?? "coordinator";
  if (!roles.has(entry.agent) || !roles.has(target) || !entry.id || !entry.inquiryId)
    throw new Error("Invalid Droid Board address");

  if (entry.kind === "delegation" || entry.kind === "proposal" || entry.kind === "recommendation") {
    if (
      entry.agent !== "coordinator" ||
      entry.parentId ||
      (entry.kind === "delegation" && target === entry.agent)
    )
      throw new Error("Invalid Droid Board coordinator message");
    return;
  }

  if (
    !parent?.boardId ||
    parent.inquiryId !== entry.inquiryId ||
    parent.phase !== entry.phase ||
    parent.target !== entry.agent
  )
    throw new Error("Invalid Droid Board reply");
  const question =
    entry.kind === "question" &&
    parent.kind === "delegation" &&
    target !== entry.agent &&
    target !== "coordinator";
  const response =
    target === parent.agent &&
    ((entry.kind === "answer" && parent.kind === "question") ||
      (entry.kind === "finding" && parent.kind === "delegation"));
  if (!question && !response) throw new Error("Invalid Droid Board reply");
  return parent;
}

function address(w: Workstream, entry: ExecutionEntry) {
  return {
    shipment: w.shipmentId,
    inquiry: entry.inquiryId,
    entry: entry.id,
    phase: String(entry.phase),
    kind: entry.kind,
    target: entry.target ?? "coordinator",
    ...(entry.parentId && { parent: entry.parentId }),
  };
}

export class DroidBoard {
  private team: ReturnType<typeof board>;

  constructor(team: ReturnType<typeof board>) {
    this.team = team;
  }

  private async receive(w: Workstream, entry: ExecutionEntry, id: string, text: string) {
    const labels = address(w, entry);
    const parent = parentOf(w, entry);
    const [sender, thread] = await Promise.all([
      this.team.as(entry.agent).me(),
      this.team.as(labels.target).thread(id, { limit: 100 }),
    ]);
    const message = parent ? thread.replies.find((reply) => reply.id === id) : thread.message;
    if (
      !message ||
      message.id !== id ||
      message.channel !== w.channel ||
      message.deleted ||
      !message.noSync ||
      message.editedAt ||
      message.by.actor !== sender.actor ||
      message.text !== text ||
      (message.replyTo ?? message.re) !== (parent?.boardId ?? null) ||
      Object.entries(labels).some(([key, value]) => message.labels[key] !== value)
    )
      throw new Error("Invalid Droid Board evidence");
    return message;
  }

  async exchange({ w }: Operation, entry: ExecutionEntry, text: string): Promise<string> {
    const parent = parentOf(w, entry);
    if (parent?.boardId) {
      // Recheck the original at its recipient before posting to a potentially stale thread.
      const audit = w.activity.find((a) => a.boardId === parent.boardId);
      if (!audit) throw new Error("Missing Droid Board parent evidence");
      await this.receive(w, parent, parent.boardId, audit.result);
    }
    const labels = address(w, entry);
    // The Board idempotency key survives a lost acknowledgement. A changed payload
    // for the same execution entry must fail verification, never fork the thread.
    const id = createHash("sha256")
      .update(JSON.stringify([w.channel, w.shipmentId, entry.inquiryId, entry.id]))
      .digest("hex");
    const post = { id, labels, text, noSync: true };
    const sender = this.team.as(entry.agent);
    const boardId =
      entry.boardId ??
      (parent?.boardId
        ? await sender.reply(parent.boardId, post)
        : await sender.post(w.channel, post)
      ).id;
    const message = await this.receive(w, entry, boardId, text);
    entry.boardId = boardId;
    if (!w.activity.some((a) => a.boardId === boardId))
      w.activity.push({
        at: Date.parse(message.createdAt),
        phase: entry.phase,
        agent: entry.agent,
        tool: parent ? "board.reply" : "board.post",
        result: message.text,
        boardId,
      });
    return message.text;
  }
}
