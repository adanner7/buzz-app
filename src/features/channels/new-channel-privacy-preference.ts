import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

const preferenceKey = "buzz-new-channels-private.v1";
const changedEvent = "buzz-new-channels-private-changed";
let unsavedPreference: boolean | undefined;

/** Device-local choice to start New channel with Private on. View intent
 * only: the person still sees and can change the switch before creating. */
export function newChannelsPrivatePreference(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) === "on";
  } catch {
    return false;
  }
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    unsavedPreference = undefined;
    listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("storage", storage);
  };
}
export function useNewChannelsPrivatePreference() {
  const enabled = useSyncExternalStore(subscribe, newChannelsPrivatePreference);
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { enabled, unsaved };
}
export function setNewChannelsPrivatePreference(enabled: boolean): void {
  unsavedPreference = enabled;
  try {
    localStorage.setItem(preferenceKey, enabled ? "on" : "off");
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** Starting new channels as private, as a device setting. */
export const newChannelsPrivateSetting = {
  key: "channels.new_private",
  description:
    "Start New channel with Private turned on. It can still be turned off for each channel before creating it.",
  schema: { type: "boolean" },
  read: () => ({
    value: newChannelsPrivatePreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setNewChannelsPrivatePreference(value as boolean),
  subscribe,
} as const satisfies DeviceSetting;
