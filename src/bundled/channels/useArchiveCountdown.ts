import { useCallback, useSyncExternalStore } from "react";
import {
  archiveCountdownChangesAt,
  archiveCountdownLabel,
} from "./archive-countdown";

/**
 * One timer serves every temporary row. It is armed for the soonest moment any
 * row's countdown changes: its warning window opening, or the next hour or
 * minute its label shows. setTimeout can't wait past ~24.8 days, and timers run
 * late after sleep, so each firing re-checks and re-arms, and the rows are also
 * checked when the window regains focus or becomes visible.
 */

const MAX_DELAY_MS = 2_147_483_647;
type Countdown = { at: number; changed: () => void };
const countdowns = new Set<Countdown>();
let timer: ReturnType<typeof setTimeout> | undefined;

function arm() {
  clearTimeout(timer);
  timer = undefined;
  let next = Number.POSITIVE_INFINITY;
  for (const countdown of countdowns) next = Math.min(next, countdown.at);
  if (next === Number.POSITIVE_INFINITY) return;
  timer = setTimeout(
    fire,
    Math.min(Math.max(0, next - Date.now()), MAX_DELAY_MS),
  );
}

function fire() {
  const now = Date.now();
  for (const countdown of [...countdowns])
    if (countdown.at <= now) countdown.changed();
  arm();
}

function wake() {
  for (const countdown of [...countdowns]) countdown.changed();
  arm();
}

function watch(deadline: number, listener: () => void) {
  const countdown: Countdown = {
    at: archiveCountdownChangesAt(deadline, Date.now()),
    changed() {
      countdown.at = archiveCountdownChangesAt(deadline, Date.now());
      listener();
    },
  };
  if (countdowns.size === 0) {
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
  }
  countdowns.add(countdown);
  arm();
  return () => {
    countdowns.delete(countdown);
    if (countdowns.size === 0) {
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    }
    arm();
  };
}

/** The clock's current label for `deadline` (ms), or undefined while hidden. */
export function useArchiveCountdown(deadline: number | undefined) {
  const subscribe = useCallback(
    (listener: () => void) =>
      deadline === undefined ? () => {} : watch(deadline, listener),
    [deadline],
  );
  const snapshot = useCallback(
    () =>
      deadline === undefined
        ? undefined
        : archiveCountdownLabel(deadline, Date.now()),
    [deadline],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
