import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { RobotIcon } from "../../shared/design-system/icons";
import { useMessageDensity } from "../../shared/theme/message-density";
import { profileTarget } from "../profiles/target";
import styles from "./Messages.module.css";

/** A message row offers its group to a preview drawn under it for the row's
 * own sender. Such a preview is the group's next row, as a second message
 * from that sender would be. */
export type MessageGroup = Readonly<{
  /** The row's own avatar control, which opens its sender's profile. */
  avatar: ReactNode;
  /** The preview shows now, so the row stacks onto it. Returns its leave,
   * which is given the control that had keyboard focus in the avatar the
   * preview drew, if one had. A preview that stops or starts ending the
   * group leaves and joins again. Absent once the row ends its group
   * itself: a joined preview leaves, and the row then offers no group.
   *
   * A preview that was a row of its own until this commit gives the control
   * that had keyboard focus in its own portraits or name line, if one had.
   * The group's avatar names it from here on. */
  join:
    | ((named?: Element) => (avatarFocus: Element | undefined) => void)
    | undefined;
  /** Whether the focus a preview gave is still where the preview had it. The
   * preview that draws the group's avatar next asks, and focuses its copy. */
  takeAvatarFocus(): boolean;
  /** The row draws its own avatar although the preview is joined: keyboard
   * focus is on it, or in its profile preview. The group has one avatar, so
   * the preview draws none until that focus leaves. */
  holdsAvatar: boolean;
}>;
export const MessageGroupContext = createContext<MessageGroup | undefined>(
  undefined,
);

/** Incoming message geometry for work that has not published a response yet. */
export function AgentResponsePreview({
  name,
  pubkey,
  picture,
  participants = [],
  layout = "timeline",
  children,
  stackPrevious: stacked = false,
  continues,
  stackNext = false,
  bylineHint,
  canOpenProfile,
  openProfile,
}: {
  bylineHint?: ReactNode;
  stackPrevious?: boolean;
  /** This preview is under a message of the sender it names, in a row that
   * offers its group. It continues that group: no byline, the spacing of a
   * stacked message, and the group's avatar where bubbles end a group.
   * While `live` the message stacks onto it; `leaving`, the message is whole
   * again, with its avatar, and this keeps its spacing until it is gone. */
  continues?: "live" | "leaving" | undefined;
  /** Another preview continues the same group below this one. */
  stackNext?: boolean | undefined;
  name: string;
  pubkey: string;
  picture?: string | undefined;
  participants?: readonly {
    id: string;
    name: string;
    picture?: string | undefined;
  }[];
  layout?: "timeline" | "thread" | "continuation" | undefined;
  children: ReactNode;
  canOpenProfile?: ((target: string) => boolean) | undefined;
  openProfile?: ((target: string) => boolean) | undefined;
}) {
  // A flat list's group avatar is on its first row; a continuation keeps only
  // the label, which names the row while its byline is omitted.
  const flat = useMessageDensity() === "compact";
  const offered = useContext(MessageGroupContext);
  const group = continues ? offered : undefined;
  const stackPrevious = stacked || !!group;
  const hiddenAvatar = stackPrevious && flat;
  const avatarSlot = useRef<HTMLDivElement>(null);
  // The control last focused in the avatar or in its profile preview. The
  // preview is drawn outside the slot, but is inside it in React's tree, so
  // its focus events arrive at the slot.
  const avatarFocus = useRef<EventTarget | null>(null);
  // A row of its own names its work with its portraits and its name line. It
  // gives both up in the commit that joins a group, so they are gone before
  // the join can read the focus inside them: each reports it as it goes.
  const namedFocus = useRef<Element | undefined>(undefined);
  const names = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    return () => {
      const focused = node.ownerDocument.activeElement;
      if (!focused || !node.contains(focused)) return;
      namedFocus.current = focused;
      // Only a join in the commit that removed them takes that focus, and
      // that commit ends with this task. A hidden page detaches them too,
      // and joins when it shows, long after that focus has gone.
      queueMicrotask(() => {
        if (namedFocus.current === focused) namedFocus.current = undefined;
      });
    };
  }, []);
  const join = continues === "live" ? group?.join : undefined;
  // The group's avatar is here only while this is joined as the group's last
  // row, so no painted frame shows it on the message, or on a preview below,
  // as well. The slot outlives the leave by one commit, never painted: a slot
  // removed in the commit that leaves is gone before this cleanup can read
  // the focus inside it. A preview that joins below this one takes the avatar
  // the same way: this one leaves, with that focus, and joins again.
  const [ends, setEnds] = useState(false);
  useLayoutEffect(() => {
    if (!join) return;
    const leave = join(namedFocus.current);
    setEnds(!stackNext);
    return () => {
      // Focus in the avatar's preview is focus on the avatar.
      const focused = avatarSlot.current?.ownerDocument.activeElement;
      leave(
        focused &&
          (avatarSlot.current?.contains(focused) ||
            focused === avatarFocus.current)
          ? focused
          : undefined,
      );
      setEnds(false);
    };
  }, [join, stackNext]);
  // Bubbles end a group with its avatar: the row's own, which this preview
  // draws while it is joined as the group's last row. A row that holds its
  // avatar for the focus on it keeps it, and gives it up in the render that
  // focus leaves.
  const drawsAvatar = !!group && !flat && ends && !group.holdsAvatar;
  // Another preview drew the avatar until it left, or until this one joined
  // below it. Focus that was on it there stays on the avatar, here, as does
  // focus on what named a row of its own until it joined.
  const takeAvatarFocus = group?.takeAvatarFocus;
  useLayoutEffect(() => {
    if (drawsAvatar && takeAvatarFocus?.())
      avatarSlot.current?.querySelector("button")?.focus({
        preventScroll: true,
      });
  }, [drawsAvatar, takeAvatarFocus]);
  const avatars: typeof participants = participants.length
    ? participants.slice(0, 3)
    : [{ id: pubkey, name, picture }];
  const profileClick = (id: string) => {
    const target = profileTarget(id, { agent: true });
    if (!target || !openProfile || !canOpenProfile?.(target)) return undefined;
    return (event: MouseEvent<HTMLElement>) => {
      // WebKit does not focus a button on pointer click. The panel uses that
      // focus to return to the opener when it closes.
      event.currentTarget.focus({ preventScroll: true });
      openProfile(target);
    };
  };
  // These buttons open a profile, not the activity. They opt out of the
  // activity focus handoff, so focus leaving a retired bubble lands on the
  // next activity bubble, not on the name or portrait above it.
  const nameClick = profileClick(pubkey);
  const Author = nameClick ? "button" : "span";
  const portraits = avatars.map((agent) => ({
    ...agent,
    onClick: hiddenAvatar ? undefined : profileClick(agent.id),
  }));
  return (
    <div
      className={styles.message}
      data-stack-previous={stackPrevious || undefined}
      data-stack-next={(group && stackNext) || undefined}
      data-layout={layout}
      data-agent-response-preview=""
      data-continues-message={group ? "" : undefined}
    >
      <span className={styles.messageGutter} />
      <div className={styles.messageBody}>
        <div className={styles.messageContent}>
          {group && !flat ? (
            drawsAvatar && (
              // biome-ignore lint/a11y/noStaticElementInteractions: observes focus in the avatar and its preview; the avatar's button is the control.
              <div
                ref={avatarSlot}
                className={styles.messageAvatar}
                onFocus={(event) => {
                  avatarFocus.current = event.target;
                }}
              >
                {group.avatar}
              </div>
            )
          ) : (
            <div className={hiddenAvatar ? "sr-only" : styles.messageAvatar}>
              <span
                className={styles.agentAvatarGroup}
                data-count={Math.max(1, Math.min(participants.length, 3))}
                {...(portraits.some((agent) => agent.onClick)
                  ? {}
                  : {
                      role: "img",
                      "aria-label": participants.length
                        ? participants.map((agent) => agent.name).join(", ")
                        : name,
                    })}
              >
                {portraits.map(({ onClick, ...agent }) => {
                  const Portrait = onClick ? "button" : "span";
                  return (
                    <Portrait
                      key={agent.id}
                      ref={onClick ? names : undefined}
                      type={onClick ? "button" : undefined}
                      className={`${styles.agentAvatarGroupItem}${onClick ? ` ${styles.agentProfileButton}` : ""}`}
                      data-buzz-ui={onClick ? "" : undefined}
                      data-focus-handoff-skip={onClick ? "" : undefined}
                      title={agent.name}
                      aria-label={
                        onClick ? `View ${agent.name} profile` : undefined
                      }
                      onClick={onClick}
                    >
                      <Avatar
                        src={agent.picture}
                        alt=""
                        fallback={agent.name}
                        shape="squircle"
                        size="fill"
                      />
                    </Portrait>
                  );
                })}
              </span>
            </div>
          )}
          {!stackPrevious && (
            <div ref={names} className={styles.messageHeader}>
              <div className={styles.byline}>
                <strong className={styles.author}>
                  <Author
                    type={nameClick ? "button" : undefined}
                    className={
                      nameClick
                        ? `${styles.agentProfileButton} ${styles.authorLink}`
                        : undefined
                    }
                    data-buzz-ui={nameClick ? "" : undefined}
                    data-focus-handoff-skip={nameClick ? "" : undefined}
                    onClick={nameClick}
                  >
                    <RobotIcon
                      aria-hidden="true"
                      className={styles.authorAgentIcon}
                    />
                    {name}
                  </Author>
                </strong>
                {bylineHint}
              </div>
            </div>
          )}
          <div className={styles.messageBubble}>{children}</div>
        </div>
      </div>
    </div>
  );
}
