import { describe, expect, it } from "vitest";
import type { ChannelSummary } from "../../features/relay/contracts";
import { archiveCountdown, archiveDeadline } from "./archive-countdown";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const channel = (fields: Partial<ChannelSummary>): ChannelSummary => ({
  id: "c",
  name: "temp",
  ...fields,
});

describe("archiveDeadline", () => {
  it("counts the lifetime from the last activity, else from creation", () => {
    expect(
      archiveDeadline(
        channel({
          ttlSeconds: 3600,
          createdAt: 100,
          lastActivityAt: 500,
          activityKnown: true,
        }),
      ),
    ).toBe(4100 * 1000);
    expect(
      archiveDeadline(
        channel({ ttlSeconds: 3600, createdAt: 100, activityKnown: true }),
      ),
    ).toBe(3700 * 1000);
  });

  it("is unknown for ongoing channels and until activity has been read", () => {
    expect(
      archiveDeadline(channel({ createdAt: 100, activityKnown: true })),
    ).toBeUndefined();
    expect(
      archiveDeadline(channel({ ttlSeconds: 3600, createdAt: 100 })),
    ).toBeUndefined();
  });
});

describe("archiveCountdown", () => {
  const deadline = 100 * DAY;
  const at = (remaining: number) =>
    archiveCountdown(deadline, deadline - remaining);

  it("stays hidden until three days remain, and says when it will show", () => {
    expect(at(7 * DAY)).toEqual({
      visible: false,
      showsAt: deadline - 3 * DAY,
    });
    expect(at(3 * DAY)).toMatchObject({ visible: true });
  });

  it("counts down in the two largest units", () => {
    const label = (remaining: number) => {
      const state = at(remaining);
      return state.visible ? state.label : undefined;
    };
    expect(label(2 * DAY + 4 * HOUR + 30 * MINUTE)).toBe(
      "Archives in 2 days 4 hours",
    );
    expect(label(1 * DAY + 5 * MINUTE)).toBe("Archives in 1 day");
    expect(label(3 * HOUR + 20 * MINUTE + 59_000)).toBe(
      "Archives in 3 hours 20 minutes",
    );
    expect(label(1 * HOUR)).toBe("Archives in 1 hour");
    expect(label(12 * MINUTE + 30_000)).toBe("Archives in 12 minutes");
    expect(label(59_000)).toBe("Archives in less than a minute");
    expect(label(-5_000)).toBe("Archives in less than a minute");
  });
});
