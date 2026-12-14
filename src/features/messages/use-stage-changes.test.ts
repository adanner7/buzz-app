// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useStageChanges } from "./use-stage-changes";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Resolution queries whose listeners fire when the density leaves them. */
function stubDensity() {
  const listeners = new Map<string, Set<() => void>>();
  const query = () => `(resolution: ${window.devicePixelRatio}dppx)`;
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("matchMedia", (media: string) => {
    const watching = listeners.get(media) ?? new Set();
    listeners.set(media, watching);
    return {
      addEventListener: (_: string, listener: () => void) =>
        watching.add(listener),
      removeEventListener: (_: string, listener: () => void) =>
        watching.delete(listener),
    };
  });
  const changeTo = (density: number) => {
    const left = [...(listeners.get(query()) ?? [])];
    vi.stubGlobal("devicePixelRatio", density);
    for (const listener of left) listener();
  };
  const watched = () =>
    [...listeners.values()].reduce((count, set) => count + set.size, 0);
  return { changeTo, watched };
}

function mount() {
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect = disconnect;
    },
  );
  const changed = vi.fn();
  const stage = { current: document.createElement("div") };
  const hook = renderHook(() => useStageChanges(stage, changed));
  return { changed, disconnect, unmount: hook.unmount };
}

it("reports each step of a density change", () => {
  const { changeTo } = stubDensity();
  const { changed } = mount();
  changeTo(1.25);
  changeTo(2);
  expect(changed).toHaveBeenCalledTimes(2);
});

it("stops watching the stage and the density on unmount", () => {
  const { changeTo, watched } = stubDensity();
  const { disconnect, unmount } = mount();
  changeTo(2);
  unmount();
  expect(disconnect).toHaveBeenCalled();
  expect(watched()).toBe(0);
});
