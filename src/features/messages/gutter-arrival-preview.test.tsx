// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  Children,
  forwardRef,
  useImperativeHandle,
  type ReactElement,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Contribution } from "../../plugins/contributions";
import { SubtaskIcon } from "../../shared/design-system/icons";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
import type {
  ConversationExtensions,
  GutterMark,
} from "../conversation/contracts";
import type { ChannelMessage, ChannelWindow } from "../relay/contracts";
import { createRelaySession } from "../relay/session";
import { ChannelTimeline } from "./ChannelTimeline";
import {
  ARRIVAL_HOLD_BOUNDED_MS,
  ARRIVAL_HOLD_FULL_MS,
  describeArrivalPreview,
} from "./gutter-arrival-preview";
import { setThreadTitlePresentation } from "./thread-title-preference";

vi.mock("virtua", () => ({
  Virtualizer: forwardRef(function Virtualizer(
    {
      children,
      data = [],
    }: {
      children: ReactNode | ((row: unknown, index: number) => ReactNode);
      data?: readonly unknown[];
    },
    ref,
  ) {
    useImperativeHandle(ref, () => ({
      cache: undefined,
      findItemIndex: () => 0,
      getItemOffset: () => 0,
      scrollOffset: 0,
      scrollSize: 0,
      viewportSize: 600,
      scrollTo() {},
      scrollToIndex() {},
    }));
    return (
      <ol>
        {Children.toArray(
          typeof children === "function" ? data.map(children) : children,
        ).map((child) => (
          <li key={(child as ReactElement).key}>{child}</li>
        ))}
      </ol>
    );
  }),
}));

stubAvatarBrowserApis();

const owners: { dispose(): void }[] = [];
let reducedMotion = false;
let originalShowPopover: typeof HTMLElement.prototype.showPopover;
let originalHidePopover: typeof HTMLElement.prototype.hidePopover;

beforeEach(() => {
  reducedMotion = false;
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  originalShowPopover = HTMLElement.prototype.showPopover;
  originalHidePopover = HTMLElement.prototype.hidePopover;
  HTMLElement.prototype.showPopover = function () {
    this.style.display = "block";
  };
  HTMLElement.prototype.hidePopover = function () {
    this.style.display = "none";
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" && reducedMotion,
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  HTMLElement.prototype.showPopover = originalShowPopover;
  HTMLElement.prototype.hidePopover = originalHidePopover;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const CHANNEL = "example-channel";
const SCOPE = "example-scope";
const VIEWER = "viewer-pubkey";
const PEER = "peer-pubkey";
const PEER_TWO = "peer-two-pubkey";

function makeMessage(
  id: string,
  overrides: Partial<ChannelMessage> = {},
): ChannelMessage {
  return {
    id,
    channelId: CHANNEL,
    authorId: PEER,
    createdAt: 1792152000,
    content: "Ordinary message",
    mentions: [],
    participants: [],
    attachments: [],
    reactions: [],
    replyCount: 0,
    ...overrides,
  };
}

function makeWindow(
  rows: readonly ChannelMessage[],
  overrides: Partial<ChannelWindow> = {},
): ChannelWindow {
  return {
    channelId: CHANNEL,
    rows,
    status: "ready",
    hasMore: false,
    loadingOlder: false,
    freshness: "verified",
    error: undefined,
    ...overrides,
  };
}

function createHarness(options?: {
  initialRows?: ChannelMessage[];
  gutterMode?: boolean;
  onOpenMark?: (message: ChannelMessage) => boolean;
}) {
  const owner = createRelaySession({
    viewer: VIEWER,
    relayAuthor: "relay-pubkey",
    query: async () => [],
    media: (url) =>
      `https://media.example.org/thumb?src=${encodeURIComponent(url)}`,
  });
  owners.push(owner);
  if (options?.gutterMode !== false) {
    setThreadTitlePresentation(SCOPE, CHANNEL, "gutter");
  }
  const onOpenThread = vi.fn();
  const onOpenMark = options?.onOpenMark
    ? vi.fn(options.onOpenMark)
    : undefined;
  const markEntries: readonly Contribution<GutterMark>[] = onOpenMark
    ? [
        {
          id: "task",
          key: "example/task",
          pluginId: "example",
          revision: "one",
          title: "Task",
          matches: (row) => row.content.startsWith("Task:"),
          badge: SubtaskIcon,
          open: onOpenMark,
        },
      ]
    : [];
  const none = [] as const;
  const empty = { snapshot: () => none, subscribe: () => () => {} };
  const extensions: ConversationExtensions = {
    inline: empty,
    tools: empty,
    gutterMarks: { snapshot: () => markEntries, subscribe: () => () => {} },
  };
  const initialRows = options?.initialRows ?? [
    makeMessage("seed-1", { createdAt: 1792152000, content: "Earlier chat" }),
    makeMessage("seed-title", {
      createdAt: 1792152010,
      content: "Settled thread title",
      threadTitle: true,
    }),
  ];
  const renderTimeline = (
    rows: readonly ChannelMessage[],
    winOverrides?: Partial<ChannelWindow>,
  ) => (
    <ChannelTimeline
      transient
      channelId={CHANNEL}
      scope={SCOPE}
      viewer={VIEWER}
      queries={owner.session}
      window={makeWindow(rows, winOverrides)}
      extensions={extensions}
      onOpenLink={() => false}
      onOpenThread={onOpenThread}
    />
  );
  const view = render(renderTimeline(initialRows));
  return {
    view,
    onOpenThread,
    onOpenMark,
    update(
      rows: readonly ChannelMessage[],
      winOverrides?: Partial<ChannelWindow>,
    ) {
      view.rerender(renderTimeline(rows, winOverrides));
    },
    initialRows,
  };
}

it("classifies short single-line titles as full and longer, multi-line, or attachment titles as bounded previews", () => {
  const short = describeArrivalPreview(
    makeMessage("m1", {
      threadTitle: true,
      content: "Review release checklist for 1.4",
    }),
  );
  expect(short.full).toBe(true);
  expect(short.holdMs).toBe(ARRIVAL_HOLD_FULL_MS);
  expect(short.title).toBe("Review release checklist for 1.4");

  const boundary96 = describeArrivalPreview(
    makeMessage("m2", { threadTitle: true, content: "a".repeat(96) }),
  );
  expect(boundary96.full).toBe(true);

  const over96 = describeArrivalPreview(
    makeMessage("m3", { threadTitle: true, content: "a".repeat(97) }),
  );
  expect(over96.full).toBe(false);
  expect(over96.holdMs).toBe(ARRIVAL_HOLD_BOUNDED_MS);

  const multiline = describeArrivalPreview(
    makeMessage("m4", {
      threadTitle: true,
      threadTitleFromEdit: true,
      content: "Design review summary\nSecond line carries supporting details.",
    }),
  );
  expect(multiline.full).toBe(false);
  expect(multiline.title).toBe("Design review summary");
  expect(multiline.excerpt).toBe("Second line carries supporting details.");
  expect(multiline.holdMs).toBe(ARRIVAL_HOLD_BOUNDED_MS);

  const withAttachment = describeArrivalPreview(
    makeMessage("m5", {
      threadTitle: true,
      content: "Short caption",
      attachments: [
        {
          url: "https://example.org/frame.png",
          kind: "image",
          name: "frame.png",
        },
      ],
    }),
  );
  expect(withAttachment.full).toBe(false);
  expect(withAttachment.attachmentLabel).toBe("frame.png");
  expect(withAttachment.holdMs).toBe(ARRIVAL_HOLD_BOUNDED_MS);
});

function requireElement<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`Missing element: ${selector}`);
  return el;
}

it("suppresses initial load and older pagination, reveals live full and bounded arrivals without timestamps, and auto-settles", () => {
  const h = createHarness();
  // Initial hydration never shows an arrival preview.
  expect(document.querySelector("[data-gutter-arrival]")).toBeNull();

  // Older history pagination never triggers an arrival preview.
  const older = makeMessage("older-title", {
    createdAt: 1792151000,
    content: "Old paginated title",
    threadTitle: true,
  });
  h.update(h.initialRows, { loadingOlder: true });
  h.update([older, ...h.initialRows], { loadingOlder: false });
  expect(document.querySelector("[data-gutter-arrival]")).toBeNull();

  // Live short single-line arrival shows in full with no "now" timestamp.
  const liveShort = makeMessage("live-1", {
    createdAt: 1792152020,
    content: "Short live thread update",
    threadTitle: true,
  });
  h.update([older, ...h.initialRows, liveShort]);
  const callout = requireElement<HTMLElement>('[data-gutter-arrival="active"]');
  expect(within(callout).getByText("Short live thread update")).toBeVisible();
  expect(within(callout).queryByText(/^now$/i)).toBeNull();
  expect(callout.querySelector("[data-arrival-mode='full']")).not.toBeNull();

  // Holds for 3400ms, then retracts over 400ms and settles.
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();
  act(() => {
    vi.advanceTimersByTime(900);
  });
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();

  // Live multi-line + image attachment arrival renders bounded 2-line preview and holds 4800ms.
  const liveBounded = makeMessage("live-2", {
    createdAt: 1792152030,
    content:
      "Release notes draft\nIncludes benchmark numbers and rollout steps.",
    threadTitle: true,
    threadTitleFromEdit: true,
    attachments: [
      {
        url: "https://example.org/chart.png",
        kind: "image",
        name: "chart.png",
      },
    ],
  });
  h.update([older, ...h.initialRows, liveShort, liveBounded]);
  const boundedCallout = requireElement<HTMLElement>(
    '[data-gutter-arrival="active"]',
  );
  expect(
    boundedCallout.querySelector("[data-arrival-mode='bounded']"),
  ).not.toBeNull();
  expect(within(boundedCallout).getByText("Release notes draft")).toBeVisible();
  expect(
    within(boundedCallout).getByText(
      "Includes benchmark numbers and rollout steps.",
    ),
  ).toBeVisible();
  expect(within(boundedCallout).getByText("chart.png")).toBeVisible();
  expect(boundedCallout.querySelector("img")).toHaveAttribute(
    "src",
    expect.stringContaining("chart.png"),
  );

  // Still visible past the 3400ms full duration because bounded previews hold 4800ms.
  act(() => {
    vi.advanceTimersByTime(4000);
  });
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();
  act(() => {
    vi.advanceTimersByTime(1400);
  });
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();
});

it("silently pauses on hover or mid-exit with zero extra UI, resumes with floor, and handles clicks and Escape", () => {
  let focusedDuringOpen: Element | null = null;
  const h = createHarness({
    onOpenMark: (msg) => {
      focusedDuringOpen = document.activeElement;
      return msg.content.startsWith("Task:");
    },
  });
  const liveTask = makeMessage("live-task", {
    createdAt: 1792152020,
    content: "Task: Verify arrival click destination",
    threadTitle: true,
  });
  h.update([...h.initialRows, liveTask]);

  const callout = requireElement<HTMLElement>('[data-gutter-arrival="active"]');

  // Hover pauses silently with zero extra pause text.
  fireEvent.pointerEnter(callout);
  act(() => {
    vi.advanceTimersByTime(6000);
  });
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();
  expect(screen.queryByText(/paused/i)).toBeNull();

  // Advance until near expiry after leaving, then enter mid-exit to cancel exit and restore hold.
  fireEvent.pointerLeave(callout);
  act(() => {
    vi.advanceTimersByTime(3450);
  });
  const exiting = requireElement<HTMLElement>('[data-gutter-arrival="active"]');
  expect(exiting).toHaveAttribute("data-phase", "exit");
  fireEvent.pointerEnter(exiting);
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).toHaveAttribute("data-phase", "hold");
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();

  // Leaving after mid-exit recovery applies the 600ms minimum resume floor.
  fireEvent.pointerLeave(
    requireElement<HTMLElement>('[data-gutter-arrival="active"]'),
  );
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();

  // Clicking the arrival item focuses the persistent gutter mark before opening
  // the destination, calls matching plugin GutterMark.open() first, and dismisses.
  const persistentMark =
    requireElement<HTMLButtonElement>("[data-gutter-side]");
  fireEvent.click(
    screen.getByRole("button", {
      name: /^Task: Task: Verify arrival click destination by /,
    }),
  );
  expect(focusedDuringOpen).toBe(persistentMark);
  expect(document.activeElement).toBe(persistentMark);
  expect(h.onOpenMark).toHaveBeenCalledWith(liveTask);
  expect(h.onOpenThread).not.toHaveBeenCalled();
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();

  // Keyboard focus on an arrival item also pauses silently and falls back to onOpenThread on click.
  const liveThread = makeMessage("live-thread", {
    createdAt: 1792152030,
    content: "Fallback thread arrival",
    threadTitle: true,
  });
  h.update([...h.initialRows, liveTask, liveThread]);
  const fallbackBtn = screen.getByRole("button", {
    name: /^Open thread: Fallback thread arrival by /,
  });
  fireEvent.focus(fallbackBtn);
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(fallbackBtn).toBeVisible();
  fireEvent.click(fallbackBtn);
  expect(h.onOpenThread).toHaveBeenCalledWith("live-thread", "live-thread");
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();

  // Pressing Escape dismisses immediately.
  const liveEsc = makeMessage("live-esc", {
    createdAt: 1792152040,
    content: "Dismiss with Escape",
    threadTitle: true,
  });
  h.update([...h.initialRows, liveTask, liveThread, liveEsc]);
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();

  // Clicking the gutter mark pill dismisses the callout and expands the inline tray.
  const liveTray = makeMessage("live-tray", {
    createdAt: 1792152050,
    content: "Expand inline tray on mark click",
    threadTitle: true,
  });
  h.update([...h.initialRows, liveTask, liveThread, liveEsc, liveTray]);
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();
  const mark = requireElement<HTMLButtonElement>("[data-gutter-side]");
  fireEvent.click(mark);
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();
  expect(mark).toHaveAttribute("aria-expanded", "true");
});

it("coalesces bursts to newest 2 items + earlier footer, supersedes older seams, and respects unfocused windows and reduced motion", () => {
  const h = createHarness();

  // 3 consecutive arrivals on the same seam coalesce into one callout with newest 2 + "+1 earlier".
  const b1 = makeMessage("b1", {
    createdAt: 1792152020,
    content: "Burst item one",
    threadTitle: true,
  });
  const b2 = makeMessage("b2", {
    createdAt: 1792152021,
    authorId: PEER_TWO,
    content: "Burst item two",
    threadTitle: true,
  });
  const b3 = makeMessage("b3", {
    createdAt: 1792152022,
    content: "Burst item three",
    threadTitle: true,
  });
  const b3Cap = makeMessage("b3-cap", {
    createdAt: 1792152023,
    content: "Burst item four",
    threadTitle: true,
  });
  h.update([...h.initialRows, b1]);
  act(() => {
    vi.advanceTimersByTime(300);
  });
  h.update([...h.initialRows, b1, b2]);
  act(() => {
    vi.advanceTimersByTime(300);
  });
  h.update([...h.initialRows, b1, b2, b3]);

  const callouts = document.querySelectorAll('[data-gutter-arrival="active"]');
  expect(callouts).toHaveLength(1);
  const active = callouts[0] as HTMLElement;
  expect(within(active).queryByText("Burst item one")).toBeNull();
  expect(within(active).getByText("Burst item two")).toBeVisible();
  expect(within(active).getByText("Burst item three")).toBeVisible();
  expect(within(active).getByText("+1 earlier")).toBeVisible();

  // A 4th arrival pushes extended hold past 7000ms, where it is capped at 7000ms max.
  act(() => {
    vi.advanceTimersByTime(300);
  });
  h.update([...h.initialRows, b1, b2, b3, b3Cap]);
  expect(within(active).getByText("+2 earlier")).toBeVisible();
  act(() => {
    vi.advanceTimersByTime(6500);
  });
  expect(
    document.querySelector('[data-gutter-arrival="active"]'),
  ).not.toBeNull();
  act(() => {
    vi.advanceTimersByTime(1100);
  });
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();

  // A newer seam below supersedes an older active seam so at most one active callout exists.
  const b4 = makeMessage("b4", {
    createdAt: 1792152025,
    content: "Older seam active item",
    threadTitle: true,
  });
  h.update([...h.initialRows, b1, b2, b3, b3Cap, b4]);
  expect(
    document.querySelectorAll('[data-gutter-arrival="active"]'),
  ).toHaveLength(1);
  const dividerChat = makeMessage("chat-mid", {
    createdAt: 1792152030,
    content: "Regular chat message splitting runs",
  });
  const newerSeam = makeMessage("newer-seam", {
    createdAt: 1792152035,
    content: "Fresh seam below",
    threadTitle: true,
  });
  h.update([...h.initialRows, b1, b2, b3, b3Cap, b4, dividerChat, newerSeam]);
  const activeAfterNewSeam = document.querySelectorAll(
    '[data-gutter-arrival="active"]',
  );
  expect(activeAfterNewSeam).toHaveLength(1);
  expect(
    within(activeAfterNewSeam[0] as HTMLElement).getByText("Fresh seam below"),
  ).toBeVisible();

  // Dismiss, then verify unfocused window settles silently without replaying on focus return.
  fireEvent.keyDown(document, { key: "Escape" });
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  fireEvent(window, new Event("blur"));
  const whileBlurred = makeMessage("blurred-arrival", {
    createdAt: 1792152040,
    content: "Arrived while unfocused",
    threadTitle: true,
  });
  h.update([
    ...h.initialRows,
    b1,
    b2,
    b3,
    b3Cap,
    b4,
    dividerChat,
    newerSeam,
    whileBlurred,
  ]);
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  fireEvent(window, new Event("focus"));
  expect(document.querySelector('[data-gutter-arrival="active"]')).toBeNull();

  // Reduced motion omits the SVG rim sweep while still showing and auto-fading the callout.
  reducedMotion = true;
  const reducedHarness = createHarness();
  const rmRow = makeMessage("rm-1", {
    createdAt: 1792152060,
    content: "Reduced motion arrival",
    threadTitle: true,
  });
  reducedHarness.update([...reducedHarness.initialRows, rmRow]);
  const rmCallout = requireElement<HTMLElement>(
    '[data-gutter-arrival="active"]',
  );
  expect(rmCallout.querySelector("[data-gutter-arrival-rim]")).toBeNull();
});
