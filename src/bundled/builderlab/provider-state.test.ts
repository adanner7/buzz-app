import { expect, it } from "vitest";
import { providerState } from "./provider-state";
import { PENDING } from "./session";

it("lets the dialog close while only checking, as while a community's server is unknown", () => {
  expect(providerState(PENDING.snapshot())).toEqual({ readiness: "checking" });
  // A browser sign-in in progress must be cancelled first.
  expect(providerState({ status: "pending" })).toEqual({
    readiness: "checking",
    blocking: true,
  });
});
