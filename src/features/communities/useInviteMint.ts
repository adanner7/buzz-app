import { useCallback, useRef, useState } from "react";
import { NEVER_EXPIRES_REFUSAL } from "./admin-protocol";
import { communityRequest } from "./api";

export type Invite = {
  invite_id: string;
  code: string;
  url: string;
  /** Unix seconds, or null for a link that never expires. */
  expires_at: number | null;
  max_uses: number | null;
  uses_remaining: number | null;
};

/**
 * Mints a link; a null `ttl_secs` makes one that never expires, and `confirm`
 * acknowledges that on a relay requiring membership.
 */
export const mintInvite = (
  community: string,
  ttl_secs: number | null,
  max_uses: number | null,
  confirm = false,
) =>
  communityRequest<Invite>(
    community,
    "invite",
    ttl_secs === null
      ? {
          never_expires: true,
          ...(confirm && { confirm_never_expires: true }),
          max_uses,
        }
      : { ttl_secs, max_uses },
  );

const DAY = 24 * 60 * 60;
export const INVITE_NEVER = "never";
export const INVITE_EXPIRY = [
  ...[1, 3, 7, 30].map((days) => ({
    value: String(days * DAY),
    label: days === 1 ? "1 day" : `${days} days`,
  })),
  { value: INVITE_NEVER, label: "Never expires" },
];
export const INVITE_USES = [
  { value: "", label: "No limit" },
  ...[1, 5, 10, 25].map((uses) => ({
    value: String(uses),
    label: uses === 1 ? "1 use" : `${uses} uses`,
  })),
];

const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

/** The link minted for one choice of expiry and uses. */
export type MintedInvite = {
  settings: string;
  url?: string;
  /** Why the relay refused or the request failed. */
  failed?: string;
  /** An older relay ignored never-expires and returned a finite link. */
  unsupported?: boolean;
  /** The relay requires membership; the admin must confirm a permanent link. */
  confirm?: boolean;
};

/**
 * One community invite link and the expiry and use limit it is minted with.
 * Each choice of settings has at most one link: changing either discards the
 * link and ignores any request still in flight. Minting happens only when the
 * caller asks, since every mint creates a real link.
 */
export function useInviteMint(community: string) {
  const [ttl, setTtl] = useState(String(30 * DAY));
  const [uses, setUses] = useState("");
  const [link, setLink] = useState<MintedInvite | null>(null);
  // Generation counter: a completion from an older request is ignored.
  const minting = useRef(0);
  // The settings last asked for, so a replayed effect never mints them twice.
  const requested = useRef("");
  // Keyed by community too, so a link never outlives a change of community.
  const settings = `${community}\0${ttl}:${uses}`;
  const never = ttl === INVITE_NEVER;
  const current = link?.settings === settings ? link : null;
  const pending =
    !!current &&
    !current.url &&
    !current.failed &&
    !current.unsupported &&
    !current.confirm;
  /** Resolves to the failure to report, or nothing when the link was made,
   * needs confirming, or a newer request replaced this one. */
  const mint = useCallback(
    (confirm = false): Promise<{ error: string } | undefined> => {
      requested.current = settings;
      const request = ++minting.current;
      setLink({ settings });
      return mintInvite(
        community,
        never ? null : Number(ttl),
        uses ? Number(uses) : null,
        confirm,
      ).then(
        (invite) => {
          if (minting.current !== request) return undefined;
          setLink(
            never && invite.expires_at !== null
              ? { settings, unsupported: true }
              : { settings, url: invite.url },
          );
          return undefined;
        },
        (reason) => {
          if (minting.current !== request) return undefined;
          requested.current = "";
          const error = message(reason);
          if (never && !confirm && error === NEVER_EXPIRES_REFUSAL) {
            setLink({ settings, confirm: true });
            return undefined;
          }
          setLink({ settings, failed: error });
          return { error };
        },
      );
    },
    [community, settings, never, ttl, uses],
  );
  /** Drops the link and any request in flight, as a new visit needs. */
  const discard = useCallback(() => {
    ++minting.current;
    requested.current = "";
    setLink(null);
  }, []);
  /** Whether the current settings were already asked for. */
  const alreadyRequested = useCallback(
    () => requested.current === settings,
    [settings],
  );
  const choose = (set: (value: string) => void) => (value: string) => {
    discard();
    set(value);
  };
  return {
    ttl,
    uses,
    never,
    setTtl: choose(setTtl),
    setUses: choose(setUses),
    current,
    url: current?.url,
    pending,
    mint,
    discard,
    requested: alreadyRequested,
  };
}
