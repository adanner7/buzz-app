import type { ChannelSummary } from "../../features/relay/contracts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The clock shows only when cleanup is this close, whatever the lifetime. */
export const ARCHIVE_WARNING_MS = 3 * DAY_MS;

/**
 * When the relay will archive a temporary channel, in ms, as far as this client
 * can tell: its lifetime after the last activity, or after creation when the
 * channel has none. The relay also restarts the lifetime on activity the client
 * doesn't count, such as agents-only messages, so this is never later than the
 * relay's deadline. Unknown until activity has been read, so a loading list
 * never shows every old channel as about to archive.
 */
export function archiveDeadline(channel: ChannelSummary): number | undefined {
  if (channel.ttlSeconds === undefined || !channel.activityKnown)
    return undefined;
  const since = channel.lastActivityAt ?? channel.createdAt;
  return since === undefined ? undefined : (since + channel.ttlSeconds) * 1000;
}

export type ArchiveCountdown =
  | { visible: true; label: string }
  /** `showsAt` is when the warning window opens. */
  | { visible: false; showsAt: number };

export function archiveCountdown(
  deadline: number,
  now: number,
): ArchiveCountdown {
  const remaining = deadline - now;
  if (remaining > ARCHIVE_WARNING_MS)
    return { visible: false, showsAt: deadline - ARCHIVE_WARNING_MS };
  return { visible: true, label: `Archives in ${remainingLabel(remaining)}` };
}

/** The two largest units of days, hours and minutes, rounded down. */
function remainingLabel(remaining: number) {
  if (remaining < MINUTE_MS) return "less than a minute";
  const days = Math.floor(remaining / DAY_MS);
  const hours = Math.floor((remaining % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((remaining % HOUR_MS) / MINUTE_MS);
  const parts =
    days > 0
      ? [unit(days, "day"), unit(hours, "hour")]
      : hours > 0
        ? [unit(hours, "hour"), unit(minutes, "minute")]
        : [unit(minutes, "minute")];
  return parts.filter(Boolean).join(" ");
}

function unit(count: number, name: string) {
  if (count === 0) return "";
  return `${count} ${name}${count === 1 ? "" : "s"}`;
}
