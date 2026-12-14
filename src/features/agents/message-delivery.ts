import { bytesToHex } from "nostr-tools/utils";
import type { BuzzClient } from "../../buzz-mcp/client";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import type { RelayEvent } from "../relay/events";
import { MAX_CONTENT_BYTES, bytes } from "./catalog-envelope";
import { AGENT_KEY, type AgentKey } from "./membership";
import type { AgentEventTemplate } from "./native";
import type { AgentWake, Agents } from "./types";
import { messageJournal } from "./message-delivery-storage";

export type QueueAgentMessage = Readonly<{
  operationId: string;
  channel: string;
  root?: string;
  replyTo?: string;
  text: string;
  wake?: AgentKey;
}>;

type PostStatus = "queued" | "confirmed" | "refused" | "unknown";
type WakeStatus = "pending" | "delivered" | "dropped" | "unknown";
export type AgentMessageReceipt = Readonly<{
  operationId: string;
  status: PostStatus;
  eventId?: string;
  wakeStatus?: WakeStatus;
}>;
export type AgentMessageDelivery = Readonly<{
  status(caller: AgentKey, operationId: string): Promise<AgentMessageReceipt>;
  wake(
    caller: AgentKey,
    operationId: string,
    recipient: AgentKey,
    wake: AgentWake,
    options: Parameters<Agents["wake"]>[2],
  ): Promise<Readonly<{ status: WakeStatus }>>;
}>;

type Operation = Readonly<{
  partition: string;
  plugin: string;
  caller: AgentKey;
}>;
type Route = Readonly<{
  channel: string;
  root: string | undefined;
  replyTo: string | undefined;
  wake: AgentKey | undefined;
}>;

export type MessageDeliveryRow = Readonly<{
  key: [string, string, AgentKey, string];
  partition: string;
  pending?: string;
  digest: string;
  route: Route;
  text?: string;
  signed?: RelayEvent;
  attempted?: true;
  receipt: AgentMessageReceipt;
}>;

type LocalAccess = "allowed" | "denied" | "unknown";
type DeliveryHost = Readonly<{
  access(operation: Operation, route: Route, admission?: true): LocalAccess;
  sign(operation: Operation, template: AgentEventTemplate): Promise<RelayEvent>;
  post(
    operation: Operation,
    event: RelayEvent,
  ): Promise<Exclude<PostStatus, "queued">>;
}>;

const operationKey = (
  operation: Operation,
  id: string,
): MessageDeliveryRow["key"] => {
  if (typeof id !== "string" || !/^[!-~]{1,128}$/.test(id))
    throw new Error("Invalid message operation ID");
  return [operation.partition, operation.plugin, operation.caller, id];
};
const hex = /^[0-9a-f]{64}$/;
function optionalId(value: unknown, pattern: RegExp) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error("Invalid message delivery intent");
  return value;
}

function messageRoute(input: QueueAgentMessage): Route {
  const { channel } = input;
  if (typeof channel !== "string" || !channel || channel.length > 128)
    throw new Error("Invalid message channel");
  const root = optionalId(input.root, hex);
  const replyTo = optionalId(input.replyTo, hex);
  if (replyTo && (!root || replyTo === root))
    throw new Error("A nested reply needs a different thread root");
  return { channel, root, replyTo, wake: optionalId(input.wake, AGENT_KEY) };
}

function messageText({ text }: QueueAgentMessage) {
  if (
    typeof text !== "string" ||
    !text.trim() ||
    bytes(text) > MAX_CONTENT_BYTES
  )
    throw new Error("Invalid message text");
  return text;
}

function template(row: MessageDeliveryRow): AgentEventTemplate {
  const { channel, root, replyTo } = row.route;
  if (row.text === undefined) throw new Error("Queued message has no text");
  return {
    kind: 9,
    content: row.text,
    tags: [
      ["h", channel],
      ["audience", "agents"],
      // Distinct operations can have identical text and timestamps.
      ["client-id", row.digest],
      ...(root
        ? [
            ["e", root, "", "root"],
            ["e", replyTo ?? root, "", "reply"],
          ]
        : []),
    ],
  };
}

type WakeDelivery = Readonly<{
  recipient: AgentKey;
  wake: AgentWake;
  run(route: Route): ReturnType<Agents["wake"]>;
  check(): void;
}>;

function sameWake(route: Route, { recipient, wake }: WakeDelivery) {
  const thread = route.replyTo ?? route.root;
  return (
    route.wake === recipient &&
    wake.channel === route.channel &&
    wake.root === thread &&
    wake.topLevel === (thread ? undefined : true)
  );
}

export class AgentMessageOutbox {
  private readonly draining = new Set<string>();

  constructor(private readonly host: DeliveryHost) {}

  private finish(
    row: MessageDeliveryRow,
    status: PostStatus,
    eventId?: string,
  ) {
    return messageJournal().change(row.key, (current) => {
      if (current?.receipt.status !== "queued" || current.digest !== row.digest)
        return current;
      const wakeStatus =
        status === "refused" && row.route.wake
          ? "dropped"
          : row.receipt.wakeStatus;
      return {
        key: row.key,
        partition: row.partition,
        digest: row.digest,
        route: row.route,
        receipt: {
          operationId: row.receipt.operationId,
          status,
          ...(eventId ? { eventId } : {}),
          ...(wakeStatus ? { wakeStatus } : {}),
        },
      };
    });
  }

  private async prepare(operation: Operation, row: MessageDeliveryRow) {
    const signed =
      row.signed ?? (await this.host.sign(operation, template(row)));
    const saved = await messageJournal().change(row.key, (current) => {
      if (current?.receipt.status !== "queued" || current.digest !== row.digest)
        return current;
      return { ...current, signed, attempted: true };
    });
    return saved?.signed?.id === signed.id ? signed : undefined;
  }

  private async deliver(row: MessageDeliveryRow) {
    const [partition, plugin, caller] = row.key;
    const operation = { partition, plugin, caller };
    const access = this.host.access(operation, row.route);
    if (access === "denied") {
      await this.finish(
        row,
        row.attempted ? "unknown" : "refused",
        row.signed?.id,
      );
      return;
    }
    if (access === "unknown") return;
    const signed = await this.prepare(operation, row);
    if (!signed) return;
    // The sign and journal write can outlive a roster or identity update.
    const current = this.host.access(operation, row.route);
    if (current === "denied") {
      await this.finish(row, row.attempted ? "unknown" : "refused", signed.id);
      return;
    }
    if (current === "unknown") return;
    const status = await this.host
      .post(operation, signed)
      .catch(() => "unknown" as const);
    // On replay a refusal cannot settle whether the previous attempt got in.
    await this.finish(
      row,
      row.attempted && status === "refused" ? "unknown" : status,
      signed.id,
    );
  }

  async queue(
    operation: Operation,
    input: QueueAgentMessage,
    check: () => void,
  ) {
    const key = operationKey(operation, input.operationId);
    const route = messageRoute(input);
    const text = messageText(input);
    const intent = new TextEncoder().encode(JSON.stringify([key, route, text]));
    const digest = bytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", intent)),
    );
    const row = await messageJournal().change(key, (existing) => {
      check();
      if (existing) return existing;
      if (this.host.access(operation, route, true) !== "allowed")
        throw new Error(
          "Posting access to this exact conversation is unavailable",
        );
      return {
        key,
        partition: operation.partition,
        pending: operation.partition,
        route,
        text,
        digest,
        receipt: {
          operationId: key[3],
          status: "queued",
          ...(route.wake ? { wakeStatus: "pending" } : {}),
        },
      };
    });
    if (row?.digest !== digest)
      throw new Error("Message operation ID already has a different intent");
    return row.receipt;
  }

  async status(operation: Operation, id: string) {
    return (
      (await messageJournal().get(operationKey(operation, id)))?.receipt ?? {
        operationId: id,
        status: "unknown" as const,
      }
    );
  }

  async wake(
    operation: Operation,
    id: string,
    delivery: WakeDelivery,
  ): Promise<Readonly<{ status: WakeStatus }>> {
    const key = operationKey(operation, id);
    let claimed = false;
    const row = await messageJournal().change(key, (existing) => {
      delivery.check();
      if (!existing) return;
      const { route, receipt } = existing;
      if (!sameWake(route, delivery))
        throw new Error("Wake does not match the queued message");
      if (receipt.status !== "confirmed" || receipt.wakeStatus !== "pending")
        return existing;
      claimed = true;
      // This is the only handoff claim. A crash may hide its outcome.
      return { ...existing, receipt: { ...receipt, wakeStatus: "unknown" } };
    });
    if (!claimed || !row)
      return { status: row?.receipt.wakeStatus ?? "unknown" };
    const outcome = await delivery.run(row.route);
    await messageJournal().change(key, (current) =>
      current?.digest === row.digest && current.receipt.wakeStatus === "unknown"
        ? {
            ...current,
            receipt: { ...current.receipt, wakeStatus: outcome.status },
          }
        : current,
    );
    return outcome;
  }

  async drain(partition: string, signal: AbortSignal) {
    if (this.draining.has(partition)) return;
    this.draining.add(partition);
    try {
      await navigator.locks.request(
        `buzz-agent-messages:${partition}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return;
          const rows = await messageJournal().pending(partition);
          for (const row of rows) {
            if (signal.aborted) break;
            await this.deliver(row).catch((error: unknown) =>
              console.warn(
                "Agent message delivery deferred",
                row.receipt.operationId,
                error,
              ),
            );
          }
        },
      );
    } finally {
      this.draining.delete(partition);
    }
  }
}

type Queue = (
  client: BuzzClient,
  channel: string | undefined,
  input: QueueAgentMessage,
  check: () => void,
) => Promise<AgentMessageReceipt>;
export const messageQueues = new WeakMap<AddedTool, Queue>();
