// @vitest-environment jsdom
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { expect, it, vi } from "vitest";
import { appClient } from "../../buzz-mcp/app-client";
import { callSessionTool } from "../../buzz-mcp/session-tools";
import type { AttentionValue } from "./attention";
import { attentionD, revision } from "./attention-relay";
import type { AgentReads, MemoryListing } from "./reads";
import { readyAgentReads } from "./reads";
import { setup } from "./service-setup";
import {
  bot,
  channel,
  event,
  fakeRelay,
  other,
  plaza,
  sibling,
  viewer,
} from "./service-testing";
import { flatChannel, soloChat } from "./solo-chat";
import type { AgentStore } from "./state";
import { memoryStorage } from "./test-fakes";
import type { RelayData } from "../relay/service";
import type { RelayEvent } from "../relay/events";

const origin = "https://relay.example.test";
const agents = [bot, sibling].map((pubkey, index) => ({
  pubkey,
  relay: "wss://relay.example.test",
  owner: viewer,
  type: "example/echo",
  name: `Agent ${index}`,
  deleted: false,
}));
const listing = (body: string): MemoryListing => ({
  entries: [{ slug: "core", body, createdAt: 1 }],
  partial: false,
});
/** A session signed in as the agent `pubkey` itself. */
function own(pubkey: string) {
  const fake = fakeRelay(origin);
  fake.signIn(pubkey);
  const { session, scope } = fake.relay.snapshot();
  return { session, scope: scope ?? "", relay: fake.relay, origin, fake };
}

it("shares the owner's community session between its agents on the desktop", async () => {
  const { service, session } = await setup({
    identities: agents.map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(service.snapshot().running).toHaveLength(2));
  // Both read through the owner's own session, in the same community.
  expect(service.conversationReads(bot)?.connection).toBe(session);
  expect(service.conversationReads(sibling)?.connection).toBe(session);
  expect(service.relay(bot)).toBe(service.relay(sibling));
  expect(service.relay(bot)?.snapshot().viewer).toBe(viewer);
});

it("gives two agents of one community their own connections and reads", async () => {
  const { service } = await setup({
    identities: agents.map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(service.snapshot().running).toHaveLength(2));
  const mine = own(bot);
  const theirs = own(sibling);
  const memory = vi.fn(async () => listing("mine"));
  const stopMine = service.connectAgent(
    { key: bot, owner: viewer, pubkey: bot },
    { ...mine, memoryListing: memory },
  );
  service.connectAgent(
    { key: sibling, owner: viewer, pubkey: sibling },
    { ...theirs, memoryListing: async () => listing("theirs") },
  );
  expect(service.snapshot().running).toHaveLength(2);
  expect(service.relay(bot)).toBe(mine.relay);
  expect(service.relay(sibling)).toBe(theirs.relay);
  expect(service.conversationReads(bot)?.connection).toBe(mine.session);
  expect(service.conversationReads(sibling)?.connection).toBe(theirs.session);
  // Its core memory is read through the listing it was given, not the owner's.
  await expect(service.core(bot)).resolves.toBe("mine");
  await expect(service.core(sibling)).resolves.toBe("theirs");
  expect(memory).toHaveBeenCalled();
  // Disconnecting one stops only that one.
  stopMine();
  expect(service.snapshot().running.map((agent) => agent.pubkey)).toEqual([
    sibling,
  ]);
});

it("reads a session signed in as the agent itself", async () => {
  const { relay, session } = own(bot);
  const agent = {
    relay: "wss://relay.example.test",
    owner: viewer,
    pubkey: bot,
  };
  const signal = new AbortController().signal;
  const reads: AgentReads = await readyAgentReads(relay, agent, signal);
  expect(reads.connection).toBe(session);
  const solo = {
    snapshot: () => ({
      status: "ready",
      viewer: bot,
      session: {
        channels: {
          list: () => ({
            status: "ready",
            channels: [{ id: "chat", channelType: "solo" }],
          }),
        },
      },
    }),
  } as unknown as RelayData;
  await expect(soloChat(() => solo, viewer, "chat", signal, bot)).resolves.toBe(
    true,
  );
  await expect(soloChat(() => solo, viewer, "chat", signal)).resolves.toBe(
    false,
  );
  expect(flatChannel(solo, agent, "chat")).toBe(true);
  expect(
    flatChannel(solo, { ...agent, pubkey: sibling }, "chat"),
  ).toBeUndefined();
});

const mention = (id: string) => ({
  events: [
    event(id, {
      pubkey: viewer,
      tags: [
        ["h", channel],
        ["p", bot],
      ],
    }),
  ],
});

it("starts an agent's turn only from its own connection once it has one", async () => {
  const f = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const mine = own(bot);
  f.service.connectAgent({ key: bot, owner: viewer, pubkey: bot }, mine);
  f.emit(mention("owner"));
  mine.fake.emit(mention("mine"));
  await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(f.run).toHaveBeenCalledTimes(1);
  const trigger = f.run.mock.calls[0]?.[0].trigger;
  expect(
    trigger?.type === "mention" && trigger.event.id.replace(/0+$/, ""),
  ).toBe("mine");
});

it("keeps an agent's watched channels live on its own connection", async () => {
  const f = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const mine = own(bot);
  f.service.connectAgent({ key: bot, owner: viewer, pubkey: bot }, mine);
  await f.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/plaza": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: [plaza],
        kinds: [9],
      },
    },
  });
  await vi.waitFor(() =>
    expect([...mine.fake.attended].flat()).toContain(plaza),
  );
  expect([...f.attended].flat()).not.toContain(plaza);
});

it("refreshes only the reconnecting agent's memory on its own connection", async () => {
  const { service } = await setup({
    identities: agents.map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(service.snapshot().running).toHaveLength(2));
  const mine = own(bot);
  const theirs = own(sibling);
  const memory = vi.fn(async () => listing("mine"));
  const other = vi.fn(async () => listing("theirs"));
  service.connectAgent(
    { key: bot, owner: viewer, pubkey: bot },
    { ...mine, memoryListing: memory },
  );
  service.connectAgent(
    { key: sibling, owner: viewer, pubkey: sibling },
    { ...theirs, memoryListing: other },
  );
  await expect(service.core(bot)).resolves.toBe("mine");
  await expect(service.core(sibling)).resolves.toBe("theirs");
  const mineBefore = memory.mock.calls.length;
  const otherBefore = other.mock.calls.length;
  mine.fake.recover();
  await vi.waitFor(() =>
    expect(memory.mock.calls.length).toBeGreaterThan(mineBefore),
  );
  expect(other.mock.calls.length).toBe(otherBefore);
});

it("says the owner can read a channel only through the owner's session", async () => {
  const { service } = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(service.snapshot().running).toHaveLength(1));
  expect(service.conversationReads(bot)?.ownerReadable(channel)).toBe(true);
  const mine = own(bot);
  service.connectAgent({ key: bot, owner: viewer, pubkey: bot }, mine);
  const reads = service.conversationReads(bot);
  expect(reads?.channelLabel(channel)).toBeDefined();
  expect(reads?.ownerReadable(channel)).toBe(false);
});

it.each([
  ["answers", [bot, other, sibling], 1],
  ["leaves to the owner's checks", [bot, other, viewer], 0],
] as const)(
  "%s a member's mention in a group DM of %j on its own connection",
  async (_, members, turns) => {
    const f = await setup({
      identities: agents.slice(0, 1).map((a) => ({ ...a })),
    });
    await vi.waitFor(() =>
      expect(f.service.snapshot().running).toHaveLength(1),
    );
    const mine = own(bot);
    const hidden = "agent-only-dm";
    const { channels } = mine.session;
    Object.assign(mine.session, {
      channels: {
        ...channels,
        list: () => ({
          status: "ready",
          channels: [
            ...channels.list().channels,
            { id: hidden, channelType: "dm", members: [...members] },
          ],
        }),
      },
    });
    f.service.connectAgent({ key: bot, owner: viewer, pubkey: bot }, mine);
    mine.fake.emit({
      events: [
        event("asked", {
          pubkey: other,
          tags: [
            ["h", hidden],
            ["p", bot],
          ],
        }),
      ],
    });
    if (turns) await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.run).toHaveBeenCalledTimes(turns);
  },
);

it("clears an agent's activity on its own connection when it is removed", async () => {
  const f = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const mine = own(bot);
  f.service.connectAgent({ key: bot, owner: viewer, pubkey: bot }, mine);
  f.run.mockImplementationOnce((delivery) =>
    delivery.workingUntil(Promise.resolve({ ok: false, error: "Failed" })),
  );
  mine.fake.emit(mention("failed"));
  await vi.waitFor(() =>
    expect(f.activity.reader.work()[0]).toMatchObject({
      scope: mine.scope,
      state: "error",
    }),
  );
  // Its runner is retired once the Delete is saved, whether or not the
  // fake relay then lets it leave its channels.
  await f.service.remove(bot).catch(() => {});
  expect(f.activity.reader.work()).toEqual([]);
});

it("refreshes an agent's memory when its connection is replaced", async () => {
  const { service } = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(service.snapshot().running).toHaveLength(1));
  const agent = { key: bot, owner: viewer, pubkey: bot };
  service.connectAgent(agent, {
    ...own(bot),
    memoryListing: async () => listing("old"),
  });
  await expect(service.core(bot)).resolves.toBe("old");
  service.connectAgent(agent, {
    ...own(bot),
    memoryListing: async () => listing("new"),
  });
  await vi.waitFor(() => expect(service.core(bot)).resolves.toBe("new"));
});

it("hears Stop from another device on the agent's own connection", async () => {
  const decodeControl = vi.fn(async () => ({
    agent: bot,
    request: { type: "cancel_turn", channelId: channel, requestId: "stop" },
  }));
  const answerControl = vi.fn(async () => {});
  const f = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
    extend: ({ native }) =>
      Object.assign(native, { decodeControl, answerControl }),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const mine = own(bot);
  let frame = (_event: RelayEvent) => {};
  const unsubscribe = vi.fn();
  const controlAgents = vi.fn(
    (_pubkeys: readonly string[], listener: (event: RelayEvent) => void) => {
      frame = listener;
      return unsubscribe;
    },
  );
  Object.assign(mine.session, { controlAgents });
  const stop = vi.fn(async () => {});
  f.run.mockImplementationOnce((delivery) => {
    delivery.interruptible?.(stop);
    return delivery.workingUntil(new Promise(() => {}));
  });
  const disconnect = f.service.connectAgent(
    { key: bot, owner: viewer, pubkey: bot },
    mine,
  );
  mine.fake.emit(mention("active"));
  await vi.waitFor(() =>
    expect(f.activity.reader.work()[0]).toMatchObject({
      scope: mine.scope,
      stoppable: true,
    }),
  );
  await vi.waitFor(() =>
    expect(controlAgents).toHaveBeenCalledWith([bot], expect.any(Function)),
  );
  frame(event("stop", { pubkey: viewer, tags: [["p", bot]] }));
  await vi.waitFor(() =>
    expect(answerControl).toHaveBeenCalledWith(
      expect.objectContaining({ pubkey: bot }),
      expect.objectContaining({ status: "sent" }),
    ),
  );
  expect(stop).toHaveBeenCalled();
  disconnect();
  expect(unsubscribe).toHaveBeenCalled();
});

it("keeps an agent's turn running when its connection is replaced", async () => {
  const f = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const agent = { key: bot, owner: viewer, pubkey: bot };
  const first = own(bot);
  f.service.connectAgent(agent, first);
  let signal: AbortSignal | undefined;
  f.run.mockImplementationOnce((delivery) => {
    signal = delivery.signal;
    return delivery.workingUntil(new Promise(() => {}));
  });
  first.fake.emit(mention("active"));
  await vi.waitFor(() => expect(signal).toBeDefined());
  const seen: { running: string[]; relay: unknown }[] = [];
  const unsubscribe = f.service.subscribe(() =>
    seen.push({
      running: f.service.snapshot().running.map(({ pubkey }) => pubkey),
      relay: f.service.relay(bot),
    }),
  );
  const second = own(bot);
  f.service.connectAgent(agent, second);
  unsubscribe();
  expect(seen.length).toBeGreaterThan(0);
  for (const view of seen)
    expect(view).toEqual({ running: [bot], relay: second.relay });
  expect(signal?.aborted).toBe(false);
});

it("answers a mention posted while its connection was replaced, once", async () => {
  const f = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const agent = { key: bot, owner: viewer, pubkey: bot };
  const before = Math.floor(Date.now() / 1000);
  f.service.connectAgent(agent, own(bot));
  const gap = event("gap", {
    pubkey: viewer,
    created_at: before + 5,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });
  // The replacement connects well after the mention was posted.
  const now = vi.spyOn(Date, "now").mockReturnValue((before + 60) * 1000);
  try {
    const second = own(bot);
    f.service.connectAgent(agent, second);
    // Replay sends it again, as each resubscription does; it runs once.
    second.fake.emit({ events: [gap], replay: true });
    second.fake.emit({ events: [gap], replay: true });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.run).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
  }
});

it("loads attention stored on the relay through its own connection, and runs its watches", async () => {
  const home = "5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
  const storage = memoryStorage() as AgentStore;
  await storage.set(
    `buzz.agent.v1:${bot}`,
    JSON.stringify({
      pubkey: bot,
      attention: {},
      config: { reply: "ok" },
      attentionStorage: "relay",
      attentionEnabled: true,
    }),
  );
  const f = await setup({
    storage,
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const root = "e".repeat(64);
  f.native.query.mockResolvedValue([event(root, { tags: [["h", channel]] })]);
  const sign = (slug: string, value: AttentionValue) =>
    attentionD(home, slug).then(
      (d) =>
        finalizeEvent(
          {
            created_at: Math.floor(Date.now() / 1000),
            ...revision({ channel: home, d, slug, op: "create", value }),
          } as never,
          generateSecretKey(),
        ) as RelayEvent,
    );
  const records = [
    await sign("interest/pr", { type: "interest", instructions: "Report" }),
    await sign("watch/pr", {
      type: "source",
      provider: "example/command",
      enabled: true,
      interest_id: "pr",
      channel,
      root,
      config: { command: ["check"] },
    }),
  ];
  // Only the agent's own session holds its owner's attention channel.
  const mine = own(bot);
  const findLabeled = vi.fn(async () => [
    {
      id: home,
      name: "Attention",
      channelType: "system",
      visibility: "private",
      creator: viewer,
      labels: ["agent-attention", bot],
      members: [viewer, bot],
    },
  ]);
  Object.assign(mine.session.channels, { findLabeled });
  Object.assign(mine.session, {
    relayAuthor: getPublicKey(generateSecretKey()),
    snapshotRead: async () => [],
    artifactSync: true,
    artifacts: {
      follow: () => () => {},
      sync: () => ({
        snapshot: () => ({ status: "live", events: records }),
        subscribe: () => () => {},
        dispose: () => {},
      }),
    },
  });
  let runs = 0;
  f.plugin.agents.addAttentionSource({
    id: "command",
    run: async () => {
      runs++;
    },
  });
  f.service.connectAgent({ key: bot, owner: viewer, pubkey: bot }, mine);
  // Its owner made the channel, so it is found from them, and the watch
  // stored there runs.
  await vi.waitFor(() => expect(runs).toBe(1));
  expect(findLabeled).toHaveBeenCalledWith(
    expect.objectContaining({ creator: viewer }),
    expect.anything(),
  );
  expect(f.service.find(bot)?.attention["interest/pr"]).toBeDefined();
});

it("keeps a tool operation through a reconnect inside the agent's own session", async () => {
  const f = await setup({
    identities: agents.slice(0, 1).map((a) => ({ ...a })),
  });
  await vi.waitFor(() => expect(f.service.snapshot().running).toHaveLength(1));
  const mine = own(bot);
  f.service.connectAgent({ key: bot, owner: viewer, pubkey: bot }, mine);
  const handle = f.plugin.agents.handle(bot);
  if (!handle) throw new Error("Expected running agent");
  const provider = f.plugin.agents.createToolOperation("proposal");
  const consumer = f.ctx
    .extend({ pluginOwner: { id: "consumer", revision: "one" } })
    .plugin(() => {});
  await consumer.await();
  const controller = new AbortController();
  const client = appClient(handle, {
    nativeCall: () => {},
    signal: controller.signal,
    callSignal: controller.signal,
    read: vi.fn(),
    memories: async () => ({ entries: [], partial: false }),
  });
  let entered = () => {};
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  consumer.ctx.agents.addTool({
    name: "consumer_propose",
    description: "Propose a question.",
    inputSchema: { type: "object" },
    operation: provider.operation,
    async call(_client, _context, args, proof) {
      if (!proof) throw new Error("Expected operation proof");
      const authority = provider.resolve(proof, args);
      entered();
      await released;
      authority.check();
      return "accepted";
    },
  });
  const call = callSessionTool(
    client,
    { channel },
    "consumer_propose",
    { question: "Question" },
    f.service.tools(),
  );
  await inside;
  // As a token redial does: the socket drops and comes back, same session.
  mine.fake.recover();
  release();
  await expect(call).resolves.toBe("accepted");
});
