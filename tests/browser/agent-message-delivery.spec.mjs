import { test, expect } from "./source-fixture.mjs";

const endpoint = "/agent-post-test";

async function openDelivery(page, sourceOrigin, seedHistory = true) {
  await page.goto(`${sourceOrigin}/message-delivery-test`);
  return page.evaluate(
    async ({ endpoint, seedHistory }) => {
      const { eventDto } = await import("/src/features/relay/events.ts");
      const { createRelaySession } = await import(
        "/src/features/relay/session.ts"
      );
      const { keypair, metadata, signed } = await import(
        "/src/features/relay/testing.ts"
      );
      const { AgentMessageOutbox, messageQueues } = await import(
        "/src/features/agents/message-delivery.ts"
      );
      const { nativeToolClient } = await import(
        "/src/features/agents/tool-operation.ts"
      );
      const { callSessionTool } = await import(
        "/src/buzz-mcp/session-tools.ts"
      );
      const saved = localStorage.getItem("message-fixture-identities");
      const identities = saved
        ? JSON.parse(saved).map(({ pubkey, secret }) => ({
            pubkey,
            secret: new Uint8Array(secret),
          }))
        : Array.from({ length: 4 }, () => keypair());
      localStorage.setItem(
        "message-fixture-identities",
        JSON.stringify(
          identities.map(({ pubkey, secret }) => ({
            pubkey,
            secret: [...secret],
          })),
        ),
      );
      const [viewer, caller, relay, recipient] = identities;
      const channel = "10000000-0000-4000-8000-000000000001";
      const op = {
        partition: "message-delivery-browser",
        plugin: "release-status",
        caller: caller.pubkey,
      };
      const root = signed(viewer, {
        kind: 40002,
        content: "Topic",
        tags: [["h", channel]],
      });
      const parent = signed(viewer, {
        kind: 9,
        content: "Discussion",
        tags: [
          ["h", channel],
          ["e", root.id, "", "reply"],
        ],
      });
      const roster = (role, version) =>
        signed(relay, {
          kind: 39002,
          content: "",
          created_at: 1700000000 + version,
          tags: [
            ["d", channel],
            ["p", viewer.pubkey, "", "owner"],
            ["p", caller.pubkey, "", role],
          ],
        });
      const summary = metadata(relay, channel, "Release", 1700000000, [
        ["public"],
        ["t", "forum"],
      ]);
      let receive;
      let queryCount = 0;
      const app = createRelaySession({
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        async query(filters) {
          queryCount++;
          return [
            ...new Set(
              filters.flatMap(
                (filter) =>
                  filter.kinds?.flatMap((kind) =>
                    kind === 39002
                      ? [roster("bot", 0)]
                      : kind === 39000
                        ? [summary]
                        : [],
                  ) ?? [],
              ),
            ),
          ];
        },
        media() {},
        subscribe(callbacks) {
          receive = callbacks.receive;
          return { update() {}, prioritize() {}, retry() {}, dispose() {} };
        },
      });
      const { session } = app;
      session.channels.ensureList();
      if (session.channels.list().status !== "ready") {
        await new Promise((resolve) => {
          const stop = session.channels.subscribeList(() => {
            if (session.channels.list().status === "ready") {
              stop();
              resolve();
            }
          });
        });
      }
      if (seedHistory) receive([root, parent]);
      const makeDelivery = () =>
        new AgentMessageOutbox({
          access: (_, route, admission) =>
            session.agentMessageAccess(caller.pubkey, route, admission),
          sign: async (_, template) => eventDto(signed(caller, template)),
          post: async (_, event) => {
            const response = await fetch(endpoint, {
              method: "POST",
              body: JSON.stringify(event),
            });
            return response.json();
          },
        });
      let delivery = makeDelivery();
      const client = {
        key: caller.pubkey,
        pubkey: caller.pubkey,
        owner: viewer.pubkey,
      };
      const lifetime = new AbortController();
      nativeToolClient(client, { signal: lifetime.signal, check() {} });
      const tool = {
        name: "release_post",
        async call(authenticated, _context, args) {
          return authenticated.queueMessage(args);
        },
      };
      messageQueues.set(tool, (_, _channel, input, check) =>
        delivery.queue(op, input, check),
      );
      const route = {
        channel,
        root: root.id,
        replyTo: parent.id,
        text: "Release is ready",
      };
      const wake = { channel, root: parent.id, text: "Read the release post" };
      let wakes = 0;
      globalThis.deliveryTest = {
        queue: (operationId, extra = {}) =>
          callSessionTool(
            client,
            { channel },
            tool.name,
            { operationId, ...route, ...extra },
            [tool],
          ),
        status: (id) => delivery.status(op, id),
        otherStatus: (id) =>
          delivery.status({ ...op, plugin: "build-alerts" }, id),
        drain: () => delivery.drain(op.partition, lifetime.signal),
        revoke: () => receive([roster("guest", 1)]),
        queryCount: () => queryCount,
        wake: (id, status, crash = false) =>
          delivery.wake(op, id, {
            recipient: recipient.pubkey,
            wake,
            async run() {
              wakes++;
              if (crash) throw new Error("Wake result lost");
              return { status };
            },
            check() {},
          }),
        wakes: () => wakes,
        restart: () => {
          delivery = makeDelivery();
        },
      };
      return {
        caller: caller.pubkey,
        recipient: recipient.pubkey,
        channel,
        root: root.id,
        parent: parent.id,
      };
    },
    { endpoint, seedHistory },
  );
}

test.beforeEach(async ({ context, sourceOrigin }) => {
  await context.route(`${sourceOrigin}/message-delivery-test`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
});

test("commits while the relay is held and replays the same caller-signed post after reload", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const attempts = [];
  let accept = false;
  let releaseHeld;
  const held = new Promise((resolve) => {
    releaseHeld = resolve;
  });
  const signedEvents = new Set();
  await context.route(`${sourceOrigin}${endpoint}`, async (route) => {
    const event = route.request().postDataJSON();
    attempts.push(event);
    signedEvents.add(event.id);
    if (accept) await route.fulfill({ json: "confirmed" });
    else {
      await held;
      await route.abort().catch(() => {});
    }
  });
  try {
    const keys = await openDelivery(page, sourceOrigin);
    const before = await page.evaluate(() =>
      globalThis.deliveryTest.queryCount(),
    );
    await expect(
      page.evaluate(
        (agent) => globalThis.deliveryTest.queue("post", { wake: agent }),
        keys.recipient,
      ),
    ).resolves.toEqual({
      operationId: "post",
      status: "queued",
      wakeStatus: "pending",
    });
    expect(
      await page.evaluate(() => globalThis.deliveryTest.queryCount()),
    ).toBe(before);
    expect(attempts).toHaveLength(0);
    await page.evaluate(() => {
      void globalThis.deliveryTest.drain();
    });
    await expect.poll(() => attempts.length).toBe(1);
    await expect(
      page.evaluate(() => globalThis.deliveryTest.wake("post", "delivered")),
    ).resolves.toEqual({ status: "pending" });

    // The relay saw the event. The first window never gets its answer.
    await page.close();
    releaseHeld();
    accept = true;
    const restored = await context.newPage();
    await openDelivery(restored, sourceOrigin, false);
    await expect(
      restored.evaluate(() => globalThis.deliveryTest.status("post")),
    ).resolves.toEqual({
      operationId: "post",
      status: "queued",
      wakeStatus: "pending",
    });
    await restored.evaluate(() => globalThis.deliveryTest.drain());
    expect(attempts).toHaveLength(2);
    expect(signedEvents.size).toBe(1);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0]).toMatchObject({
      kind: 9,
      pubkey: keys.caller,
      tags: expect.arrayContaining([
        ["h", keys.channel],
        ["e", keys.root, "", "root"],
        ["e", keys.parent, "", "reply"],
      ]),
    });
    await expect(
      restored.evaluate(() => globalThis.deliveryTest.status("post")),
    ).resolves.toEqual({
      operationId: "post",
      status: "confirmed",
      eventId: attempts[0].id,
      wakeStatus: "pending",
    });
    const contender = await context.newPage();
    await openDelivery(contender, sourceOrigin, false);
    const windows = [restored, contender];
    const outcomes = await Promise.all(
      windows.map((tab) =>
        tab.evaluate(() => globalThis.deliveryTest.wake("post", "delivered")),
      ),
    );
    expect(outcomes).toContainEqual({ status: "delivered" });
    expect(
      await restored.evaluate(() => globalThis.deliveryTest.status("post")),
    ).toMatchObject({ status: "confirmed", wakeStatus: "delivered" });
    const wakes = await Promise.all(
      windows.map((tab) => tab.evaluate(() => globalThis.deliveryTest.wakes())),
    );
    expect(wakes.sort()).toEqual([0, 1]);
  } finally {
    releaseHeld();
  }
});

test("keeps immutable intent, checks applied caller access and keeps uncertain wakes claimed", async ({
  page,
  context,
  sourceOrigin,
}) => {
  let posts = 0;
  await context.route(`${sourceOrigin}${endpoint}`, (route) => {
    posts++;
    return route.fulfill({ json: "confirmed" });
  });
  const { recipient } = await openDelivery(page, sourceOrigin);
  const effects = await page.evaluate(async (agent) => {
    const host = globalThis.deliveryTest;
    const refusal = (run) => run().catch((error) => error.message);
    const badRoute = await refusal(() =>
      host.queue("wrong-root", { root: "a".repeat(64) }),
    );
    await host.queue("act", { wake: agent });
    const duplicate = await host.queue("act", { wake: agent });
    const changed = await refusal(() =>
      host.queue("act", { wake: agent, text: "changed" }),
    );
    const isolated = await host.otherStatus("act");
    await host.queue("post-only");
    await host.drain();
    const postOnly = await host.status("post-only");
    const noWake = await refusal(() => host.wake("post-only", "delivered"));
    const crash = await host.wake("act", "delivered", true);
    host.restart();
    const recovered = await host.status("act");
    const retry = await host.wake("act", "delivered");
    await host.queue("revoked");
    host.revoke();
    await host.drain();
    const revoked = await host.status("revoked");
    const denied = await refusal(() => host.queue("new"));
    return {
      badRoute,
      duplicate,
      changed,
      isolated,
      postOnly,
      noWake,
      crash,
      recovered,
      retry,
      revoked,
      denied,
      wakes: host.wakes(),
    };
  }, recipient);
  expect(effects).toMatchObject({
    badRoute: "Posting access to this exact conversation is unavailable",
    duplicate: { status: "queued", wakeStatus: "pending" },
    changed: "Message operation ID already has a different intent",
    isolated: { status: "unknown" },
    postOnly: { status: "confirmed" },
    noWake: "Wake does not match the queued message",
    crash: { status: "unknown" },
    recovered: { status: "confirmed", wakeStatus: "unknown" },
    retry: { status: "unknown" },
    revoked: { status: "refused" },
    denied: "Posting access to this exact conversation is unavailable",
    wakes: 1,
  });
  expect(effects.postOnly.wakeStatus).toBeUndefined();
  expect(posts).toBe(2);
});
