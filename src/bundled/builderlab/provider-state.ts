import type { AgentProviderSnapshot } from "../../features/agents/service";
import type { LoginSnapshot } from "./session";

/** What the agents page shows for Builderlab while signed in as `state`. */
export function providerState(state: LoginSnapshot): AgentProviderSnapshot {
  if (state.status === "signed-in")
    return state.account?.canUseRemoteAgents
      ? { readiness: "ready" }
      : {
          readiness: "attention",
          attentionLabel: null,
          attentionDescription: "Unavailable for this account",
        };
  if (state.status === "pending")
    // A check with no browser step, such as finding the community's sign-in
    // server, has nothing to cancel, so its dialog can close.
    return state.checking
      ? { readiness: "checking" }
      : { readiness: "checking", blocking: true };
  return { readiness: "attention", attentionLabel: "Log in to Builderlab" };
}
