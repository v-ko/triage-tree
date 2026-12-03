import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, TaskItemViewState } from "../AppViewState";
import {
  type AgentDispatchKind,
  defaultDispatchKindForItem,
  noteActions,
} from "../actions/notes";

const DISPATCH_OPTIONS: ReadonlyArray<{
  kind: AgentDispatchKind;
  shortLabel: string;
  menuLabel: string;
  hint: string;
}> = [
  {
    kind: "implement",
    shortLabel: "Implement",
    menuLabel: "Start implementation",
    hint: "Ask agent to implement this issue",
  },
  {
    kind: "review",
    shortLabel: "Review",
    menuLabel: "Start review",
    hint: "Ask agent to review the completed work",
  },
  {
    kind: "assess",
    shortLabel: "Assess",
    menuLabel: "Assess issue",
    hint: "Ask agent to assess context and clarify open questions",
  },
  {
    kind: "plan",
    shortLabel: "Plan",
    menuLabel: "Triage & plan",
    hint: "Ask agent to inspect context and propose a plan",
  },
  {
    kind: "continue",
    shortLabel: "Continue",
    menuLabel: "Continue work",
    hint: "Ask agent to pick up remaining work",
  },
  {
    kind: "next-step",
    shortLabel: "Next step",
    menuLabel: "Offer next step",
    hint: "Ask agent to take or propose the next step",
  },
];

export const AgentDispatchButton: React.FC<{
  state: AppViewState;
  item: TaskItemViewState;
  agentId: string;
}> = observer(({ state, item, agentId }) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const defaultKind = defaultDispatchKindForItem({
    isDone: item.isDone,
    isReviewNeeded: item.isReviewNeeded,
    isReady: item.isReady,
    isInProgressExplicit: item.isInProgressExplicit,
    isFrozen: item.isFrozenSelf,
    isRejected: item.isRejected,
  });
  const primary = defaultKind
    ? (DISPATCH_OPTIONS.find((o) => o.kind === defaultKind) ?? DISPATCH_OPTIONS[4])
    : null;

  useLayoutEffect(() => {
    if (!menuOpen || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    const menuW = 216;
    const estH = 220;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left;
    if (left + menuW > vw - 8) left = Math.max(8, rect.right - menuW);
    let top = rect.bottom + 4;
    if (top + estH > vh - 8) top = Math.max(8, rect.top - estH - 4);
    setMenuPos({ top, left });
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current?.contains(target) || wrapRef.current?.contains(target)) {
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

  const send = async (kind: AgentDispatchKind) => {
    if (busy || !state.t3Connected) return;
    setMenuOpen(false);
    setBusy(true);
    try {
      await noteActions.dispatchAssignedAgent(state, item.id, kind);
    } catch (err) {
      console.error("Failed to dispatch agent prompt:", err);
    } finally {
      setBusy(false);
    }
  };

  if (!defaultKind || !primary) {
    return null;
  }

  const disabled = busy || !state.t3Connected;

  const menu =
    menuOpen && menuPos
      ? createPortal(
          <div
            ref={menuRef}
            className="agent-dispatch-menu"
            role="menu"
            style={{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {DISPATCH_OPTIONS.map((opt) => (
              <button
                key={opt.kind}
                type="button"
                role="menuitem"
                disabled={disabled}
                className={`agent-dispatch-menu-item ${
                  opt.kind === defaultKind ? "is-default" : ""
                }`}
                title={opt.hint}
                onClick={() => void send(opt.kind)}
              >
                <span className="agent-dispatch-menu-title">{opt.menuLabel}</span>
                {opt.kind === defaultKind && (
                  <span className="agent-dispatch-menu-tag">default</span>
                )}
              </button>
            ))}
            <div className="agent-state-menu-sep" />
            <button
              type="button"
              role="menuitem"
              className="agent-dispatch-menu-item muted"
              title="Hide this button without sending a message"
              onClick={() => {
                setMenuOpen(false);
                noteActions.dismissAgentPending(state, agentId);
              }}
            >
              <span className="agent-dispatch-menu-title">Dismiss (don't notify)</span>
            </button>
          </div>,
          document.body
        )
      : null;

  return (
    <div
      ref={wrapRef}
      className={`agent-dispatch-split kind-${defaultKind} ${menuOpen ? "menu-open" : ""}`}
      draggable={false}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button
        type="button"
        className="agent-dispatch-main"
        disabled={disabled}
        title={
          state.t3Connected
            ? `${primary.menuLabel} — ${primary.hint}`
            : "Not connected to local T3 Code server"
        }
        onClick={() => void send(defaultKind)}
      >
        <span className="agent-dispatch-play" aria-hidden="true">
          ▶
        </span>
        <span>{busy ? "Sending…" : primary.shortLabel}</span>
      </button>
      <button
        type="button"
        className="agent-dispatch-caret"
        disabled={busy}
        title="Choose prompt action or dismiss"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        ▾
      </button>
      {menu}
    </div>
  );
});
