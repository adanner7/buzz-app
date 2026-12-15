import { useEffect, useId, useSyncExternalStore } from "react";
import { managesCommunity } from "../../features/communities/roster";
import {
  INVITE_EXPIRY,
  INVITE_USES,
  useInviteMint,
} from "../../features/communities/useInviteMint";
import { writeClipboardText } from "../../shared/clipboard";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { Input } from "../../shared/design-system/ui/Input";
import { InputGroup } from "../../shared/design-system/ui/InputGroup";
import { Select } from "../../shared/design-system/ui/Select";
import type { CommunityMembership } from "../moderation/membership";
import styles from "./ChannelMembersDialog.module.css";

/**
 * For a community owner or admin only, lets them invite someone who isn't in
 * the community yet. The link admits them to the community, not to this
 * channel. Nothing is minted until the admin asks: every mint creates a real
 * link.
 */
export function ChannelInviteSection({
  membership,
  ...props
}: InviteProps & { membership: CommunityMembership }) {
  const role = useSyncExternalStore(
    membership.subscribe,
    () => membership.snapshot().role,
  );
  useEffect(() => membership.ensure(), [membership]);
  return managesCommunity(role) ? <InviteSomeoneNew {...props} /> : null;
}

type InviteProps = {
  /** The community origin the link admits people to. */
  community: string;
  communityName: string;
  /** Opens the community's invite links, where a link can be revoked. */
  onManageLinks?: (() => void) | undefined;
};

function InviteSomeoneNew({
  community,
  communityName,
  onManageLinks,
}: InviteProps) {
  const heading = useId();
  const invite = useInviteMint(community);
  const { current, url, pending } = invite;
  const create = (confirm = false) => void invite.mint(confirm);
  return (
    <section className={styles.memberGroup} aria-labelledby={heading}>
      <h3
        id={heading}
        className={`${styles.groupHeading} pb-2 text-caption text-subtle`}
      >
        Invite someone new
      </h3>
      <div className={styles.invite}>
        <p className="text-body-sm text-subtle">
          Anyone with this link can join {communityName}.
        </p>
        <div className={styles.inviteSettings}>
          <Select
            size="sm"
            label="Expires after"
            value={invite.ttl}
            groups={[{ label: "", options: INVITE_EXPIRY }]}
            onValueChange={invite.setTtl}
          />
          <Select
            size="sm"
            label="Max uses"
            value={invite.uses}
            groups={[{ label: "", options: INVITE_USES }]}
            onValueChange={invite.setUses}
          />
        </div>
        {url ? (
          // Keyed by the link, so a new link never shows an older copy's result.
          <CopyInviteLink key={url} url={url} />
        ) : (
          !current?.unsupported && (
            <div>
              <Button
                variant="subtle"
                size="sm"
                loading={pending}
                onClick={() => create()}
              >
                Create link
              </Button>
            </div>
          )
        )}
        {current?.failed && (
          <p role="alert" className="text-body-sm text-danger">
            {current.failed}
          </p>
        )}
        {current?.unsupported && (
          <p role="status" className="text-body-sm">
            This relay can’t make permanent links yet. Choose an expiry instead.
          </p>
        )}
        {url && onManageLinks && (
          <div>
            <Button variant="link" size="text" onClick={onManageLinks}>
              Manage invite links
            </Button>
          </div>
        )}
      </div>
      {current?.confirm && (
        <AlertDialog
          title="Create a permanent link?"
          description="This community requires membership. Anyone with this link can join until you revoke it."
          onClose={invite.discard}
          actions={
            <>
              <Button onClick={invite.discard}>Cancel</Button>
              <Button variant="primary" onClick={() => create(true)}>
                Create permanent link
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}

function CopyInviteLink({ url }: { url: string }) {
  const copy = useCopyFeedback({ reportsRefusal: true });
  return (
    <InputGroup
      trailing={
        <>
          <Button
            size="sm"
            aria-label="Copy invite link"
            onClick={() => void copy.copy(() => writeClipboardText(url))}
          >
            <CopyLabel
              label="Copy link"
              copied={copy.copied}
              failed={copy.failed}
            />
          </Button>
          {copy.status}
        </>
      }
    >
      <Input aria-label="Community invite link" readOnly value={url} />
    </InputGroup>
  );
}
