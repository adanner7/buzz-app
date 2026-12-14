import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { Contribution } from "../../plugins/contributions";
import { avatarMedia } from "../../shared/avatar-source";
import { PaperclipIcon } from "../../shared/design-system/icons";
import {
  behindActiveOverlay,
  behindModal,
  observeOverlays,
} from "../../shared/design-system/overlayLayer";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import type { GutterMark } from "../conversation/contracts";
import {
  GutterMarkBadge,
  matchingGutterMark,
} from "../conversation/GutterMark";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import {
  ARRIVAL_VISIBLE_BURST_ITEMS,
  arrivalThumbnailUrl,
  buildRoundedPerimeterPath,
  describeArrivalPreview,
  type GutterArrivalPhase,
  type GutterArrivalSide,
  rimStrokeDash,
} from "./gutter-arrival-preview";
import styles from "./GutterMarkRun.module.css";

const SIDE_OFFSET = 8;
const EDGE_INSET = 8;
const TOP_INSET = 6;

export type GutterArrivalCalloutProps = {
  anchorRef: RefObject<HTMLButtonElement | null>;
  side: GutterArrivalSide;
  phase: GutterArrivalPhase;
  rows: readonly ChannelMessage[];
  contributions: readonly Contribution<GutterMark>[];
  session: RelaySession;
  profiles: ReadonlyMap<string, Profile>;
  agentPubkeys: ReadonlySet<string>;
  resolveName(pubkey: string, fallback: string): string;
  initialProgress: number;
  subscribeProgress?:
    | ((listener: (ratio: number) => void) => () => void)
    | undefined;
  reducedMotion: boolean;
  interactive: boolean;
  onOpenRow(row: ChannelMessage): void;
  onDismiss(): void;
  onPauseChange(source: "card-hover" | "card-focus", paused: boolean): void;
};

export function GutterArrivalCallout({
  anchorRef,
  side,
  phase,
  rows,
  contributions,
  session,
  profiles,
  agentPubkeys,
  resolveName,
  initialProgress,
  subscribeProgress,
  reducedMotion,
  interactive,
  onOpenRow,
  onDismiss,
  onPauseChange,
}: GutterArrivalCalloutProps) {
  const positionerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const trackPathRef = useRef<SVGPathElement>(null);
  const arcPathRef = useRef<SVGPathElement>(null);
  const progressRef = useRef(initialProgress);
  progressRef.current = initialProgress;
  const originYRef = useRef(18);

  const syncRim = useCallback(
    (progress: number) => {
      progressRef.current = progress;
      if (reducedMotion) return;
      const card = cardRef.current;
      const svg = svgRef.current;
      const track = trackPathRef.current;
      const arc = arcPathRef.current;
      if (!card || !svg || !track || !arc) return;
      const width = card.clientWidth;
      const height = card.clientHeight;
      if (!width || !height) return;
      const radius =
        Number.parseFloat(getComputedStyle(card).borderTopLeftRadius) || 16;
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const d = buildRoundedPerimeterPath(
        width,
        height,
        radius,
        side,
        originYRef.current,
      );
      track.setAttribute("d", d);
      arc.setAttribute("d", d);
      const dash = rimStrokeDash(progress);
      arc.setAttribute("stroke-dasharray", dash.dasharray);
      arc.setAttribute("stroke-dashoffset", dash.dashoffset);
      arc.setAttribute("stroke-opacity", dash.visible ? "1" : "0");
    },
    [reducedMotion, side],
  );

  const position = useCallback(() => {
    const positioner = positionerRef.current;
    const card = cardRef.current;
    const anchor = anchorRef.current;
    if (!positioner || !card || !anchor) return;

    const anchorRect = anchor.getBoundingClientRect();
    const scroller = anchor.closest<HTMLElement>("[data-message-scroller]");
    const boundary = anchor.closest<HTMLElement>("[data-overlay-boundary]");
    const scrollerRect = scroller?.getBoundingClientRect();
    const boundaryRect = boundary?.getBoundingClientRect();

    // Hide when the anchor mark has scrolled out of the visible scroller.
    if (
      scrollerRect &&
      scrollerRect.height > 0 &&
      (anchorRect.bottom < scrollerRect.top + 2 ||
        anchorRect.top > scrollerRect.bottom + 8)
    ) {
      positioner.dataset.anchorHidden = "";
      return;
    }
    delete positioner.dataset.anchorHidden;

    const boundLeft = boundaryRect?.left ?? 0;
    const boundRight = boundaryRect?.right ?? window.innerWidth;
    const viewportTop = scrollerRect
      ? Math.max(scrollerRect.top, boundaryRect?.top ?? 0)
      : (boundaryRect?.top ?? 0);
    const viewportBottom = scrollerRect
      ? Math.min(
          scrollerRect.bottom,
          boundaryRect?.bottom ?? window.innerHeight,
        )
      : (boundaryRect?.bottom ?? window.innerHeight);

    if (side === "left") {
      const left = Math.round(anchorRect.right + SIDE_OFFSET);
      const available = Math.max(
        160,
        Math.floor(boundRight - left - EDGE_INSET),
      );
      positioner.style.left = `${left}px`;
      positioner.style.right = "auto";
      positioner.style.setProperty("--available-width", `${available}px`);
    } else {
      const right = Math.round(
        window.innerWidth - anchorRect.left + SIDE_OFFSET,
      );
      const available = Math.max(
        160,
        Math.floor(anchorRect.left - SIDE_OFFSET - boundLeft - EDGE_INSET),
      );
      positioner.style.left = "auto";
      positioner.style.right = `${right}px`;
      positioner.style.setProperty("--available-width", `${available}px`);
    }

    const cardHeight = card.offsetHeight || 56;
    const topLimit = viewportTop + TOP_INSET;
    const bottomLimit = viewportBottom - EDGE_INSET;
    let desiredTop = anchorRect.top;
    if (bottomLimit > topLimit && desiredTop + cardHeight > bottomLimit) {
      desiredTop = bottomLimit - cardHeight;
    }
    if (desiredTop < topLimit) {
      desiredTop = topLimit;
    }

    positioner.style.top = `${Math.round(desiredTop)}px`;
    const originY = Math.round(
      anchorRect.top + anchorRect.height / 2 - desiredTop,
    );
    originYRef.current = originY;
    card.style.setProperty("--arrival-origin-y", `${originY}px`);
    syncRim(progressRef.current);
  }, [anchorRef, side, syncRim]);

  // Promote to the top layer and respect active modals/menus, as PreviewCard does.
  useLayoutEffect(() => {
    const positioner = positionerRef.current;
    if (!positioner) return;
    const update = () => {
      const anchor = anchorRef.current;
      if (anchor && behindActiveOverlay(anchor, positioner)) {
        positioner.hidePopover?.();
      } else {
        try {
          if (!positioner.matches?.(":popover-open"))
            positioner.showPopover?.();
        } catch {
          positioner.showPopover?.();
        }
      }
    };
    update();
    const stopObserving = observeOverlays(update);
    return () => {
      stopObserving();
      try {
        positioner.hidePopover?.();
      } catch {
        /* Already closed or detached. */
      }
    };
  }, [anchorRef]);

  // Track anchor, card size, scroller scroll, and window resize.
  useLayoutEffect(() => {
    position();
    const frame = requestAnimationFrame(position);
    const anchor = anchorRef.current;
    const card = cardRef.current;
    const scroller = anchor?.closest<HTMLElement>("[data-message-scroller]");
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => position())
        : undefined;
    if (card) observer?.observe(card);
    if (anchor) observer?.observe(anchor);
    if (scroller) observer?.observe(scroller);
    scroller?.addEventListener("scroll", position, { passive: true });
    window.addEventListener("resize", position, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      scroller?.removeEventListener("scroll", position);
      window.removeEventListener("resize", position);
    };
  }, [anchorRef, position]);

  useLayoutEffect(() => {
    if (rows.length > 0 && phase) position();
  }, [position, rows.length, phase]);

  // Subscribe to 60fps rim progress updates without React re-renders.
  useEffect(() => {
    if (!subscribeProgress || reducedMotion) return;
    return subscribeProgress((ratio) => syncRim(ratio));
  }, [subscribeProgress, reducedMotion, syncRim]);

  // Escape dismisses the active arrival callout immediately.
  useEffect(() => {
    if (!interactive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const anchor = anchorRef.current;
      if (
        anchor &&
        (behindModal(anchor) ||
          behindActiveOverlay(anchor, positionerRef.current))
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [interactive, anchorRef, onDismiss]);

  // Clear card hover/focus pause flags if this callout unmounts while hovered.
  useEffect(
    () => () => {
      if (interactive) {
        onPauseChange("card-hover", false);
        onPauseChange("card-focus", false);
      }
    },
    [interactive, onPauseChange],
  );

  if (!rows.length || typeof document === "undefined") return null;

  const visible = rows.slice(-ARRIVAL_VISIBLE_BURST_ITEMS);
  const hiddenCount = Math.max(0, rows.length - visible.length);
  const name = (row: ChannelMessage) =>
    resolveName(
      row.authorId,
      profiles.get(row.authorId)?.name ?? row.authorId.slice(0, 10),
    );
  const firstVisible = visible[0];
  const groupLabel =
    rows.length === 1 && firstVisible
      ? `New message from ${name(firstVisible)}`
      : `${rows.length} new messages`;

  return createPortal(
    <div
      ref={positionerRef}
      popover="manual"
      className={styles.arrivalPositioner}
      data-gutter-arrival-positioner=""
      data-side={side}
      aria-hidden={!interactive || undefined}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: This groups message arrival preview items, not form fields. */}
      <div
        ref={cardRef}
        className={styles.arrivalCallout}
        role="group"
        aria-label={groupLabel}
        data-gutter-arrival={interactive ? "active" : "settling"}
        data-side={side}
        data-phase={phase}
        style={
          { "--arrival-origin-y": `${originYRef.current}px` } as CSSProperties
        }
        onPointerEnter={() => {
          if (interactive) onPauseChange("card-hover", true);
        }}
        onPointerLeave={() => {
          if (interactive) onPauseChange("card-hover", false);
        }}
        onFocus={() => {
          if (interactive) onPauseChange("card-focus", true);
        }}
        onBlur={(event) => {
          if (
            interactive &&
            !event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            onPauseChange("card-focus", false);
          }
        }}
      >
        {!reducedMotion && (
          <svg
            ref={svgRef}
            className={styles.arrivalRim}
            data-gutter-arrival-rim=""
            aria-hidden="true"
          >
            <path
              ref={trackPathRef}
              className={styles.arrivalRimTrack}
              fill="none"
              strokeWidth="1.25"
            />
            <path
              ref={arcPathRef}
              className={styles.arrivalRimArc}
              pathLength={1000}
              fill="none"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </svg>
        )}
        {visible.map((row) => {
          const mark = matchingGutterMark(contributions, row);
          const authorName = name(row);
          const info = describeArrivalPreview(row);
          const kindLabel = mark?.title ?? "Thread";
          const thumbUrl = arrivalThumbnailUrl(row, session.media);
          const isAgent =
            agentPubkeys.has(row.authorId) ||
            !!profiles.get(row.authorId)?.isAgent;
          const hasSecondLineMeta =
            !info.full && (!!info.excerpt || row.attachments.length > 0);
          return (
            <SurfaceButton
              key={row.id}
              type="button"
              data-buzz-ui=""
              data-arrival-item={row.id}
              data-arrival-mode={info.full ? "full" : "bounded"}
              tabIndex={interactive ? 0 : -1}
              className={styles.arrivalItem}
              aria-label={`${mark?.open ? mark.title : "Open thread"}: ${info.title} by ${authorName}`}
              onClick={() => {
                if (!interactive) return;
                // Thread navigation remembers the opener for return focus.
                anchorRef.current?.focus({ preventScroll: true });
                onDismiss();
                onOpenRow(row);
              }}
            >
              <span className={styles.arrivalLine1}>
                <Avatar
                  alt=""
                  fallback={authorName}
                  size="tiny"
                  src={avatarMedia(
                    profiles.get(row.authorId)?.picture,
                    session.media,
                  )}
                  shape={isAgent ? "squircle" : "circle"}
                />
                <span className={styles.arrivalAuthor}>{authorName}</span>
                <span className={styles.arrivalKind}>
                  <span className={styles.arrivalKindIcon} aria-hidden="true">
                    <GutterMarkBadge mark={mark} />
                  </span>
                  <span>{kindLabel}</span>
                </span>
                {hasSecondLineMeta && (
                  <span className={styles.arrivalTitleClamp}>{info.title}</span>
                )}
              </span>
              {info.full ? (
                <span className={styles.arrivalFullText}>{info.title}</span>
              ) : hasSecondLineMeta ? (
                <span className={styles.arrivalExcerptRow}>
                  {info.excerpt && (
                    <span className={styles.arrivalExcerpt}>
                      {info.excerpt}
                    </span>
                  )}
                  {row.attachments.length > 0 && (
                    <span className={styles.arrivalAttachment}>
                      {thumbUrl && (
                        <img
                          className={styles.arrivalThumb}
                          src={thumbUrl}
                          alt=""
                        />
                      )}
                      <PaperclipIcon
                        className={styles.arrivalClip}
                        aria-hidden="true"
                      />
                      <span className={styles.arrivalAttachmentLabel}>
                        {info.attachmentLabel}
                      </span>
                    </span>
                  )}
                </span>
              ) : (
                <span className={styles.arrivalBoundedText}>{info.title}</span>
              )}
            </SurfaceButton>
          );
        })}
        {hiddenCount > 0 && (
          <div className={styles.arrivalBurstFooter}>
            +{hiddenCount} earlier
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
