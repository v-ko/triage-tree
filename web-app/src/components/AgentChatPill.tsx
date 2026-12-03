import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { T3TargetState } from "../actions/notes";
import type { T3DisplayState } from "../services/T3Service";
import {
  CheckMarkIcon,
  ErrorAlertIcon,
  SnowflakeIcon,
  SpinnerIcon,
  UnreadBellIcon,
  UserIcon,
  WaitingQuestionIcon,
} from "./Icons";

interface AgentChatPillProps {
  title: string;
  tooltip: string;
  displayState: T3DisplayState;
  isLocalT3: boolean;
  isHuman?: boolean;
  isArchived?: boolean;
  isOpenedInT3?: boolean;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
  snoozedUntil?: string | null;
  hasNotes?: boolean;
  notesHint?: string;
  connected: boolean;
  busy?: boolean;
  fillWidth?: boolean;
  compact?: boolean;
  onOpen: (e: React.MouseEvent) => void;
  onOpenAlt?: () => void;
  altOpenLabel?: string;
  onSelectState?: (target: T3TargetState, opts?: { snoozedUntil?: string }) => void;
  onRename?: (opts: { title?: string; randomName?: boolean }) => Promise<void> | void;
  onUnassign?: () => void;
  unassignLabel?: string;
}

const STATE_LABELS: Record<T3DisplayState, string> = {
  regular: "Read",
  done: "Unread",
  frozen: "Frozen",
  settled: "Settled",
  running: "Running",
  waiting: "Waiting for input",
  error: "Failed",
};

function formatSnoozeUntil(iso: string | null | undefined): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  const now = new Date();
  // Indefinite-style snoozes (e.g. our 10y default) display simply as "Frozen"
  if (dt.getTime() - now.getTime() > 366 * 86_400_000) return "";
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) return `Today ${hh}:${mm}`;
  const tmrw = new Date(now);
  tmrw.setDate(tmrw.getDate() + 1);
  if (
    dt.getFullYear() === tmrw.getFullYear() &&
    dt.getMonth() === tmrw.getMonth() &&
    dt.getDate() === tmrw.getDate()
  ) {
    return `Tomorrow ${hh}:${mm}`;
  }
  const month = dt.toLocaleString(undefined, { month: "short" });
  return `${month} ${dt.getDate()} ${hh}:${mm}`;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

const CTX_RING_RADIUS = 11.5;
const CTX_RING_CIRCUMFERENCE = 2 * Math.PI * CTX_RING_RADIUS;

/**
 * Visually distinct pill for T3 chat threads / assigned agents:
 * - Left: circular avatar badge (human icon, or agent context usage ring + percentage)
 * - Middle: rounded pill body with title & optional micro-indicators
 * - Right: oversized circular agent state badge that opens a full state switcher menu
 * - Right-click anywhere on the pill: agent context menu (open, rename, archive/unarchive, unassign)
 */
export const AgentChatPill: React.FC<AgentChatPillProps> = ({
  title,
  tooltip,
  displayState,
  isLocalT3,
  isHuman = false,
  isArchived = false,
  isOpenedInT3 = false,
  contextUsedTokens = null,
  contextMaxTokens = null,
  snoozedUntil = null,
  hasNotes = false,
  notesHint = "",
  connected,
  busy = false,
  fillWidth = false,
  compact = false,
  onOpen,
  onOpenAlt,
  altOpenLabel,
  onSelectState,
  onRename,
  onUnassign,
  unassignLabel,
}) => {
  const effectiveState: T3DisplayState = isLocalT3 && !isHuman ? displayState : "regular";
  const canChangeState = Boolean(isLocalT3 && !isHuman && connected && onSelectState && !busy);
  const canRename = Boolean((isLocalT3 || isHuman) && onRename);
  const canOpenAlt = Boolean(isLocalT3 && !isHuman && onOpenAlt);
  const canArchive = Boolean(isLocalT3 && !isHuman && onSelectState);
  const canUnassign = Boolean(onUnassign);
  const hasCtxMenu = canRename || canOpenAlt || canArchive || canUnassign;
  const renameReady = isHuman || connected;
  const hasExtraStateAction = effectiveState === "running" || effectiveState === "waiting";

  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const badgeBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [ctxPos, setCtxPos] = useState<{ top: number; left: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!menuOpen || !badgeBtnRef.current) return;
    const rect = badgeBtnRef.current.getBoundingClientRect();
    const menuWidth = 176;
    const estHeight = hasExtraStateAction ? 176 : 140;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.right - menuWidth;
    if (left < 8) left = 8;
    if (left + menuWidth > vw - 8) left = vw - menuWidth - 8;
    let top = rect.bottom + 5;
    if (top + estHeight > vh - 8) {
      top = Math.max(8, rect.top - estHeight - 5);
    }
    setMenuPos({ top, left });
  }, [menuOpen, hasExtraStateAction]);

  useLayoutEffect(() => {
    if (!ctxMenu) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estW = renaming ? 248 : 216;
    const itemCount =
      (canOpenAlt ? 1 : 0) +
      (canRename ? (isHuman ? 1 : 2) : 0) +
      (canArchive ? 1 : 0) +
      (canUnassign ? 1 : 0);
    const estH = renaming ? 112 : Math.max(48, 18 + itemCount * 34);
    let left = ctxMenu.x;
    let top = ctxMenu.y;
    if (left + estW > vw - 8) left = Math.max(8, vw - estW - 8);
    if (top + estH > vh - 8) top = Math.max(8, vh - estH - 8);
    setCtxPos({ top, left });
  }, [ctxMenu, renaming, canOpenAlt, canRename, canArchive, canUnassign, isHuman]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        menuRef.current?.contains(target) ||
        badgeBtnRef.current?.contains(target)
      ) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    const onScroll = () => setMenuOpen(false);

    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (ctxMenuRef.current?.contains(e.target as Node)) return;
      if (!renameBusy) setCtxMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !renameBusy) {
        e.stopPropagation();
        setCtxMenu(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [ctxMenu, renameBusy]);

  const pick = (target: T3TargetState, opts?: { snoozedUntil?: string }) => {
    setMenuOpen(false);
    onSelectState?.(target, opts);
  };

  const runRename = async (opts: { title?: string; randomName?: boolean }) => {
    if (!onRename || renameBusy || !renameReady) return;
    if (!opts.randomName && !(opts.title || "").trim()) return;
    setRenameBusy(true);
    setRenameError(null);
    try {
      await onRename(opts);
      setCtxMenu(null);
      setRenaming(false);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenameBusy(false);
    }
  };

  const renderStateIcon = (st: T3DisplayState) => {
    if (st === "settled") return <CheckMarkIcon />;
    if (st === "frozen") return <SnowflakeIcon />;
    if (st === "done") return <UnreadBellIcon />;
    if (st === "running") return <SpinnerIcon />;
    if (st === "waiting") return <WaitingQuestionIcon />;
    if (st === "error") return <ErrorAlertIcon />;
    return (
      <span className="agent-pill-state-emoji" aria-hidden="true">
        🫡
      </span>
    );
  };

  const snoozeLabel = effectiveState === "frozen" ? formatSnoozeUntil(snoozedUntil) : "";
  const stateLabelText = snoozeLabel
    ? `Frozen until ${snoozeLabel}`
    : STATE_LABELS[effectiveState];

  const stateTitle = !isLocalT3
    ? "Remote T3 thread"
    : !connected
      ? `${stateLabelText} (T3 offline)`
      : `${stateLabelText} — click to change state`;

  const renderStateBadge = () => {
    if (isHuman) {
      return (
        <span
          className="agent-pill-state state-regular"
          title={title}
          aria-hidden="true"
        />
      );
    }
    if (!isLocalT3 || !onSelectState) {
      return (
        <span
          className={`agent-pill-state state-${effectiveState}`}
          title={stateTitle}
          aria-label={STATE_LABELS[effectiveState]}
        >
          {renderStateIcon(effectiveState)}
        </span>
      );
    }

    return (
      <button
        ref={badgeBtnRef}
        type="button"
        className={`agent-pill-state state-${effectiveState} ${menuOpen ? "menu-open" : ""}`}
        disabled={busy || !connected}
        title={stateTitle}
        aria-label={stateTitle}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={(e) => {
          e.stopPropagation();
          if (!canChangeState) return;
          setCtxMenu(null);
          setMenuOpen((prev) => !prev);
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {renderStateIcon(effectiveState)}
      </button>
    );
  };

  const stateMenu =
    menuOpen && menuPos
      ? createPortal(
          <div
            ref={menuRef}
            className="agent-state-menu"
            role="menu"
            style={{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitemradio"
              aria-checked={effectiveState === "regular"}
              className={`agent-state-menu-item ${effectiveState === "regular" ? "active" : ""}`}
              onClick={() => pick("regular")}
            >
              <span className="agent-state-menu-dot state-regular">
                <span className="agent-state-menu-emoji" aria-hidden="true">
                  🫡
                </span>
              </span>
              <span className="agent-state-menu-label">Read</span>
              {effectiveState === "regular" && <span className="agent-state-menu-check">✓</span>}
            </button>

            <button
              type="button"
              role="menuitemradio"
              aria-checked={effectiveState === "done"}
              className={`agent-state-menu-item ${effectiveState === "done" ? "active" : ""}`}
              onClick={() => pick("done")}
            >
              <span className="agent-state-menu-dot state-done">
                <UnreadBellIcon />
              </span>
              <span className="agent-state-menu-label">Unread</span>
              {effectiveState === "done" && <span className="agent-state-menu-check">✓</span>}
            </button>

            <button
              type="button"
              role="menuitemradio"
              aria-checked={effectiveState === "frozen"}
              className={`agent-state-menu-item ${effectiveState === "frozen" ? "active" : ""}`}
              onClick={() => pick("frozen")}
            >
              <span className="agent-state-menu-dot state-frozen">
                <SnowflakeIcon />
              </span>
              <span className="agent-state-menu-label">
                {snoozeLabel ? `Frozen · ${snoozeLabel}` : "Frozen"}
              </span>
              {effectiveState === "frozen" && <span className="agent-state-menu-check">✓</span>}
            </button>

            <button
              type="button"
              role="menuitemradio"
              aria-checked={effectiveState === "settled"}
              className={`agent-state-menu-item ${effectiveState === "settled" ? "active" : ""}`}
              onClick={() => pick("settled")}
            >
              <span className="agent-state-menu-dot state-settled">
                <CheckMarkIcon />
              </span>
              <span className="agent-state-menu-label">Settled</span>
              {effectiveState === "settled" && <span className="agent-state-menu-check">✓</span>}
            </button>

            {hasExtraStateAction && <div className="agent-state-menu-sep" />}

            {effectiveState === "running" && (
              <button
                type="button"
                role="menuitem"
                className="agent-state-menu-item danger"
                onClick={() => pick("cancel")}
              >
                <span className="agent-state-menu-dot state-error">■</span>
                <span className="agent-state-menu-label">Stop run</span>
              </button>
            )}

            {effectiveState === "waiting" && (
              <button
                type="button"
                role="menuitem"
                className="agent-state-menu-item"
                onClick={(e) => {
                  setMenuOpen(false);
                  onOpen(e);
                }}
              >
                <span className="agent-state-menu-dot state-waiting">
                  <WaitingQuestionIcon />
                </span>
                <span className="agent-state-menu-label">Respond in chat</span>
              </button>
            )}
          </div>,
          document.body
        )
      : null;

  const agentContextMenu =
    ctxMenu && ctxPos
      ? createPortal(
          <div
            ref={ctxMenuRef}
            className={`agent-ctx-menu ${renaming ? "renaming" : ""}`}
            role="menu"
            style={{ top: `${ctxPos.top}px`, left: `${ctxPos.left}px` }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            {renaming ? (
              <div className="agent-rename-box">
                <input
                  type="text"
                  className="ctx-input"
                  value={renameDraft}
                  placeholder="Agent name…"
                  disabled={renameBusy}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void runRename({ title: renameDraft });
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setCtxMenu(null);
                      setRenaming(false);
                    }
                  }}
                />
                <div className="ctx-actions">
                  {!isHuman && (
                    <button
                      type="button"
                      className="tandem-btn secondary compact"
                      disabled={renameBusy || !connected}
                      title="Pick random Bulgarian name"
                      onClick={() => void runRename({ randomName: true })}
                    >
                      🎲
                    </button>
                  )}
                  <div className="spacer" />
                  <button
                    type="button"
                    className="tandem-btn secondary compact"
                    disabled={renameBusy}
                    onClick={() => {
                      setCtxMenu(null);
                      setRenaming(false);
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="tandem-btn primary compact"
                    disabled={renameBusy || !renameReady || !renameDraft.trim()}
                    onClick={() => void runRename({ title: renameDraft })}
                  >
                    {renameBusy ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {canOpenAlt && (
                  <button
                    type="button"
                    role="menuitem"
                    className="agent-state-menu-item"
                    onClick={() => {
                      setCtxMenu(null);
                      onOpenAlt?.();
                    }}
                  >
                    <span className="agent-state-menu-dot state-regular">◧</span>
                    <span className="agent-state-menu-label">
                      {altOpenLabel || "Open in Chat window"}
                    </span>
                  </button>
                )}
                {canRename && (
                  <>
                    {canOpenAlt && <div className="agent-state-menu-sep" />}
                    <button
                      type="button"
                      role="menuitem"
                      className="agent-state-menu-item"
                      disabled={!renameReady || renameBusy}
                      onClick={() => {
                        setRenameDraft(title);
                        setRenameError(null);
                        setRenaming(true);
                      }}
                    >
                      <span className="agent-state-menu-dot state-regular">✎</span>
                      <span className="agent-state-menu-label">
                        {isHuman ? "Rename…" : "Rename agent…"}
                      </span>
                    </button>
                    {!isHuman && (
                      <button
                        type="button"
                        role="menuitem"
                        className="agent-state-menu-item"
                        disabled={!connected || renameBusy}
                        onClick={() => void runRename({ randomName: true })}
                      >
                        <span className="agent-state-menu-dot state-regular">🎲</span>
                        <span className="agent-state-menu-label">Random Bulgarian name</span>
                      </button>
                    )}
                  </>
                )}
                {(canArchive || canUnassign) && (
                  <>
                    {(canOpenAlt || canRename) && <div className="agent-state-menu-sep" />}
                    {canArchive && (
                      <button
                        type="button"
                        role="menuitem"
                        className="agent-state-menu-item"
                        disabled={!canChangeState}
                        onClick={() => {
                          setCtxMenu(null);
                          onSelectState?.(isArchived ? "unarchive" : "archive");
                        }}
                      >
                        <span className="agent-state-menu-dot state-regular">
                          {isArchived ? "↩" : "◫"}
                        </span>
                        <span className="agent-state-menu-label">
                          {isArchived ? "Unarchive" : "Archive"}
                        </span>
                      </button>
                    )}
                    {canUnassign && (
                      <button
                        type="button"
                        role="menuitem"
                        className="agent-state-menu-item danger"
                        onClick={() => {
                          setCtxMenu(null);
                          onUnassign?.();
                        }}
                      >
                        <span className="agent-state-menu-dot state-error">×</span>
                        <span className="agent-state-menu-label">
                          {unassignLabel || "Unassign"}
                        </span>
                      </button>
                    )}
                  </>
                )}
              </>
            )}
            {renameError && <div className="item-ctx-error">{renameError}</div>}
          </div>,
          document.body
        )
      : null;

  const contextPercent =
    !isHuman &&
    typeof contextUsedTokens === "number" &&
    typeof contextMaxTokens === "number" &&
    contextUsedTokens >= 0 &&
    contextMaxTokens > 0
      ? Math.min(100, Math.max(0, Math.round((contextUsedTokens / contextMaxTokens) * 100)))
      : null;
  const contextLevel =
    contextPercent === null
      ? null
      : contextPercent >= 80
        ? "high"
        : contextPercent >= 60
          ? "warn"
          : "ok";
  const contextTooltip =
    contextPercent !== null && contextUsedTokens !== null && contextMaxTokens !== null
      ? `Context: ${contextPercent}% (${formatTokenCount(contextUsedTokens)} / ${formatTokenCount(contextMaxTokens)} tokens)`
      : null;
  const avatarTitle = isHuman
    ? title
    : [
        contextTooltip || "Agent avatar",
        isOpenedInT3 ? "Currently opened in T3 Code" : "",
      ]
        .filter(Boolean)
        .join("\n");

  return (
    <div
      className={[
        "agent-pill",
        `state-${effectiveState}`,
        isArchived ? "is-archived" : "",
        isOpenedInT3 ? "is-opened-in-t3" : "",
        fillWidth ? "fill-width" : "",
        compact ? "compact" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-opened-in-t3={isOpenedInT3 ? "true" : undefined}
      data-context-percent={contextPercent !== null ? String(contextPercent) : undefined}
      onContextMenu={
        hasCtxMenu
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenuOpen(false);
              setRenaming(false);
              setRenameError(null);
              setRenameDraft(title);
              setCtxMenu({ x: e.clientX, y: e.clientY });
            }
          : undefined
      }
    >
      <span
        className={[
          "agent-pill-avatar",
          isHuman ? "is-human" : "",
          contextLevel ? `has-context ctx-${contextLevel}` : "",
        ]
          .filter(Boolean)
          .join(" ")}
        title={avatarTitle}
        aria-label={contextTooltip ?? undefined}
        aria-hidden={contextTooltip ? undefined : true}
        onClick={onOpen}
      >
        {isHuman ? (
          <UserIcon />
        ) : contextPercent !== null ? (
          <>
            <svg
              className="agent-pill-ctx-ring"
              viewBox="0 0 28 28"
              aria-hidden="true"
            >
              <circle
                className="agent-pill-ctx-track"
                cx="14"
                cy="14"
                r={CTX_RING_RADIUS}
              />
              <circle
                className="agent-pill-ctx-fill"
                cx="14"
                cy="14"
                r={CTX_RING_RADIUS}
                strokeDasharray={CTX_RING_CIRCUMFERENCE}
                strokeDashoffset={
                  CTX_RING_CIRCUMFERENCE * (1 - contextPercent / 100)
                }
                transform="rotate(-90 14 14)"
              />
            </svg>
            <span
              className={`agent-pill-ctx-pct ${contextPercent >= 100 ? "is-full" : ""}`}
            >
              {contextPercent}
              <span className="agent-pill-ctx-unit">%</span>
            </span>
          </>
        ) : null}
      </span>

      <button
        type="button"
        className="agent-pill-body"
        title={[
          tooltip,
          contextTooltip || "",
          isOpenedInT3 ? "Currently opened in T3 Code" : "",
        ]
          .filter(Boolean)
          .join("\n")}
        onClick={onOpen}
      >
        {isOpenedInT3 && (
          <span className="agent-pill-t3-active-tag" title="Currently opened in T3 Code">
            <span className="agent-pill-t3-live-dot" aria-hidden="true" />
            T3
          </span>
        )}
        <span className="agent-pill-title">{title}</span>
        {!isLocalT3 && !isHuman && (
          <span className="agent-pill-tag" title="Thread belongs to another T3 environment">
            Remote
          </span>
        )}
        {isArchived && (
          <span className="agent-pill-tag" title="Archived in T3">
            Archived
          </span>
        )}
        {hasNotes && (
          <span className="agent-pill-note-hint" title={notesHint}>
            ≡
          </span>
        )}
      </button>

      {renderStateBadge()}
      {stateMenu}
      {agentContextMenu}
    </div>
  );
};
