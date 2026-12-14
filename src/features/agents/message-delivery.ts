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
type Route = Pick<QueueAgentMessage, "channel" | "root" | "replyTo" | "wake">;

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
const normalize = (input: QueueAgentMessage) => {
  const { channel, root, replyTo, text, wake } = input;
  if (
    typeof channel !== "string" ||
    !channel ||
    channel.length > 128 ||
    (root !== undefined && (typeof root !== "string" || !hex.test(root))) ||
    (replyTo !== undefined &&
      (typeof replyTo !== "string" ||
        !root ||
        !hex.test(replyTo) ||
        replyTo === root)) ||
    typeof text !== "string" ||
    !text.trim() ||
    bytes(text) > MAX_CONTENT_BYTES ||
    (wake !== undefined && (typeof wake !== "string" || !AGENT_KEY.test(wake)))
  )
    throw new Error("Invalid message delivery intent");
  return {
    route: {
      channel,
      ...(root ? { root } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(wake ? { wake } : {}),
    },
    text,
  };
};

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

export function createAgentMessageDelivery(
  host: DeliveryHost,
  storage = messageJournal,
  lock = (key: string, run: () => Promise<void>) =>
    navigator.locks.request(key, { ifAvailable: true }, async (held) => {
      if (held) await run();
    }),
) {
  const finish = async (
    key: MessageDeliveryRow["key"],
    status: PostStatus,
    eventId?: string,
  ) =>
    storage().change(key, (row) =>
      row?.receipt.status === "queued"
        ? {
            key: row.key,
            partition: row.partition,
            digest: row.digest,
            route: row.route,
            receipt: {
              ...row.receipt,
              status,
              ...(eventId ? { eventId } : {}),
              ...(status === "refused" && row.route.wake
                ? { wakeStatus: "dropped" }
                : {}),
            },
          }
        : row,
    );

  async function deliver(row: MessageDeliveryRow) {
    const { key, route } = row;
    const [partition, plugin, caller] = key;
    const operation = { partition, plugin, caller };
    const access = host.access(operation, route);
    if (access === "unknown") return;
    if (access === "denied") {
      await finish(key, row.attempted ? "unknown" : "refused", row.signed?.id);
      return;
    }
    let signed = row.signed;
    if (!signed) {
      signed = await host.sign(operation, template(row));
      const event = signed;
      const saved = await storage().change(key, (current) =>
        current?.receipt.status === "queued" && !current.signed
          ? { ...current, signed: event }
          : current,
      );
      if (saved?.signed?.id !== event.id) return;
    }
    const attempt = await storage().change(key, (current) =>
      current?.receipt.status === "queued" && current.signed?.id === signed?.id
        ? { ...current, attempted: true }
        : current,
    );
    if (!attempt?.attempted || attempt.signed?.id !== signed.id) return;
    // The sign and journal write can outlive a roster or identity update.
    const current = host.access(operation, route);
    if (current === "unknown") return;
    if (current === "denied") {
      await finish(key, row.attempted ? "unknown" : "refused", signed.id);
      return;
    }
    const status = await host
      .post(operation, signed)
      .catch(() => "unknown" as const);
    // On replay a refusal cannot settle whether the previous attempt got in.
    await finish(
      key,
      row.attempted && status === "refused" ? "unknown" : status,
      signed.id,
    );
  }

  const draining = new Set<string>();
  return {
    async queue(
      operation: Operation,
      input: QueueAgentMessage,
      check: () => void,
    ) {
      const key = operationKey(operation, input.operationId);
      const { route, text } = normalize(input);
      const intent = new TextEncoder().encode(
        JSON.stringify([key, route, text]),
      );
      const digest = bytesToHex(
        new Uint8Array(await crypto.subtle.digest("SHA-256", intent)),
      );
      const row = await storage().change(key, (existing) => {
        check();
        if (existing) return existing;
        if (host.access(operation, route, true) !== "allowed")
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
    },
    async status(operation: Operation, id: string) {
      return (
        (await storage().get(operationKey(operation, id)))?.receipt ?? {
          operationId: id,
          status: "unknown" as const,
        }
      );
    },
    async wake(
      operation: Operation,
      id: string,
      recipient: AgentKey,
      wake: AgentWake,
      run: (route: Route) => ReturnType<Agents["wake"]>,
      check: () => void,
    ): Promise<Readonly<{ status: WakeStatus }>> {
      const key = operationKey(operation, id);
      let claimed = false;
      const row = await storage().change(key, (existing) => {
        check();
        if (!existing) return;
        const { route, receipt } = existing;
        if (
          route.wake !== recipient ||
          wake.channel !== route.channel ||
          wake.root !== (route.replyTo ?? route.root) ||
          wake.topLevel !== (route.root ? undefined : true)
        )
          throw new Error("Wake does not match the queued message");
        if (receipt.status !== "confirmed" || receipt.wakeStatus !== "pending")
          return existing;
        claimed = true;
        // This is the only handoff claim. A crash may hide its outcome.
        return { ...existing, receipt: { ...receipt, wakeStatus: "unknown" } };
      });
      if (!claimed || !row)
        return { status: row?.receipt.wakeStatus ?? "unknown" };
      const outcome = await run(row.route);
      await storage().change(
        key,
        (current) =>
          current && {
            ...current,
            receipt: { ...current.receipt, wakeStatus: outcome.status },
          },
      );
      return outcome;
    },
    async drain(partition: string, signal: AbortSignal) {
      if (draining.has(partition)) return;
      draining.add(partition);
      try {
        await lock(`buzz-agent-messages:${partition}`, async () => {
          const rows = await storage().pending(partition);
          for (const row of rows) {
            if (signal.aborted) break;
            await deliver(row).catch((error: unknown) =>
              console.warn(
                "Agent message delivery deferred",
                row.receipt.operationId,
                error,
              ),
            );
          }
        });
      } finally {
        draining.delete(partition);
      }
    },
  };
}

type Queue = (
  client: BuzzClient,
  channel: string | undefined,
  input: QueueAgentMessage,
  check: () => void,
) => Promise<AgentMessageReceipt>;
export const messageQueues = new WeakMap<AddedTool, Queue>();
