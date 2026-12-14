import { bytesToHex } from "nostr-tools/utils";
import type { BuzzClient } from "../../buzz-mcp/client";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import type { RelayEvent } from "../relay/events";
import type { AgentKey } from "./membership";
import {
  messageRoute,
  messageText,
  messageTemplate,
  type MessageRoute,
} from "./message-delivery-intent";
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
export type MessageDeliveryRow = Readonly<{
  key: [string, string, AgentKey, string];
  partition: string;
  pending?: string;
  digest: string;
  route: MessageRoute;
  text?: string;
  signed?: RelayEvent;
  attempted?: true;
  receipt: AgentMessageReceipt;
}>;

type LocalAccess = "allowed" | "denied" | "unknown";
type DeliveryHost = Readonly<{
  access(
    operation: Operation,
    route: MessageRoute,
    admission?: true,
  ): LocalAccess;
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
type WakeDelivery = Readonly<{
  recipient: AgentKey;
  wake: AgentWake;
  run(route: MessageRoute): ReturnType<Agents["wake"]>;
  check(): void;
}>;

function sameWake(route: MessageRoute, { recipient, wake }: WakeDelivery) {
  const thread = route.replyTo ?? route.root;
  return (
    route.wake === recipient &&
    wake.channel === route.channel &&
    wake.root === thread &&
    wake.topLevel === (thread ? undefined : true)
  );
}

const canClaimWake = ({ status, wakeStatus }: AgentMessageReceipt) =>
  status === "confirmed" && wakeStatus === "pending";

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
      row.signed ?? (await this.host.sign(operation, messageTemplate(row)));
    const saved = await messageJournal().change(row.key, (current) => {
      if (current?.receipt.status !== "queued" || current.digest !== row.digest)
        return current;
      return { ...current, signed, attempted: true };
    });
    return saved?.signed?.id === signed.id ? signed : undefined;
  }

  private pauseDelivery(
    operation: Operation,
    row: MessageDeliveryRow,
    eventId = row.signed?.id,
  ) {
    switch (this.host.access(operation, row.route)) {
      case "denied":
        return this.finish(row, row.attempted ? "unknown" : "refused", eventId);
      case "unknown":
        return Promise.resolve();
      case "allowed":
        return undefined;
    }
  }

  private async deliver(row: MessageDeliveryRow) {
    const [partition, plugin, caller] = row.key;
    const operation = { partition, plugin, caller };
    const paused = this.pauseDelivery(operation, row);
    if (paused) return paused;
    const signed = await this.prepare(operation, row);
    if (!signed) return;
    // The sign and journal write can outlive a roster or identity update.
    const pausedAfterSign = this.pauseDelivery(operation, row, signed.id);
    if (pausedAfterSign) return pausedAfterSign;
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

  private async claimWake(
    key: MessageDeliveryRow["key"],
    delivery: WakeDelivery,
  ) {
    let claimed = false;
    const row = await messageJournal().change(key, (existing) => {
      delivery.check();
      if (!existing) return;
      if (!sameWake(existing.route, delivery))
        throw new Error("Wake does not match the queued message");
      if (!canClaimWake(existing.receipt)) return existing;
      claimed = true;
      // A crash after this write may hide the only wake's outcome.
      return {
        ...existing,
        receipt: { ...existing.receipt, wakeStatus: "unknown" },
      };
    });
    return { row, claimed };
  }

  async wake(
    operation: Operation,
    id: string,
    delivery: WakeDelivery,
  ): Promise<Readonly<{ status: WakeStatus }>> {
    const key = operationKey(operation, id);
    const { row, claimed } = await this.claimWake(key, delivery);
    if (!claimed || !row)
      return { status: row?.receipt.wakeStatus ?? "unknown" };
    const outcome = await delivery
      .run(row.route)
      .catch(() => ({ status: "unknown" as const }));
    if (outcome.status === "unknown") return outcome;
    await messageJournal().change(key, (current) =>
      current?.digest === row.digest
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
