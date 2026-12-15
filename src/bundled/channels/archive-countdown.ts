import type { ChannelSummary } from "../../features/relay/contracts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The clock shows only when cleanup is this close, whatever the lifetime. */
export const ARCHIVE_WARNING_MS = 3 * DAY_MS;

/**
 * When the relay will archive a temporary channel, in ms, as far as this client
 * can tell: its lifetime after the last activity (or creation), but never
 * before the deadline the relay last signed, which it resets when the lifetime
 * changes or the channel is unarchived. The relay also restarts the lifetime on
 * activity the client doesn't count, such as agents-only messages, so this can
 * be earlier than the relay's deadline, never later. Unknown until activity has
 * been read, so a loading list never shows every old channel as about to
 * archive.
 */
export function archiveDeadline(channel: ChannelSummary): number | undefined {
  if (channel.ttlSeconds === undefined || !channel.activityKnown)
    return undefined;
  const since = channel.lastActivityAt ?? channel.createdAt;
  const fromActivity =
    since === undefined ? undefined : (since + channel.ttlSeconds) * 1000;
  const signed =
    channel.ttlDeadline === undefined ? undefined : channel.ttlDeadline * 1000;
  if (fromActivity === undefined) return signed;
  return signed === undefined ? fromActivity : Math.max(fromActivity, signed);
}

/** The clock's hint and accessible name, or undefined while it stays hidden.
 * The sidebar hides it until `warning` remains; the header always shows it. */
export function archiveCountdownLabel(
  deadline: number,
  now: number,
  warning = ARCHIVE_WARNING_MS,
): string | undefined {
  const remaining = deadline - now;
  if (remaining > warning) return undefined;
  if (remaining <= 0) return "Archives soon";
  return `Archives in ${remainingLabel(remaining)}`;
}

/** When `archiveCountdownLabel` next changes, in ms; Infinity when it won't. */
export function archiveCountdownChangesAt(
  deadline: number,
  now: number,
  warning = ARCHIVE_WARNING_MS,
) {
  const remaining = deadline - now;
  if (remaining > warning) return deadline - warning;
  if (remaining <= 0) return Number.POSITIVE_INFINITY;
  // The label rounds down by hours while a day or more remains, by minutes
  // below that; it changes once remaining drops below the current multiple.
  const step = remaining >= DAY_MS ? HOUR_MS : MINUTE_MS;
  return deadline - Math.floor(remaining / step) * step + 1;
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
