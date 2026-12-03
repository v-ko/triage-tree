import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "mobx-react-lite";
import { AppViewState, VisibleTreeRow } from "../AppViewState";
import { treeActions } from "../actions/tree";
import type { IssueStatus } from "../model/TaskItem";
import {
  DoneIcon,
  InProgressIcon,
  ReadyIcon,
  RejectIcon,
  ReviewNeededIcon,
} from "./Icons";

interface StatusOption {
  value: IssueStatus;
  label: string;
  cssKey: string;
  danger?: boolean;
  sepBefore?: boolean;
}

const ISSUE_STATUS_OPTIONS: ReadonlyArray<StatusOption> = [
  { value: "", label: "Draft", cssKey: "draft" },
  { value: "ready", label: "Ready", cssKey: "ready" },
  { value: "in-progress", label: "In Progress", cssKey: "in-progress" },
  { value: "review-needed", label: "Review needed", cssKey: "review-needed" },
  { value: "done", label: "Done", cssKey: "done", sepBefore: true },
  { value: "rejected", label: "Rejected", cssKey: "rejected", danger: true },
];

const STATUS_LABELS: Record<IssueStatus, string> = {
  "": "Draft",
  ready: "Ready",
  "in-progress": "In Progress",
  "review-needed": "Review needed",
  done: "Done",
  rejected: "Rejected",
};

function renderStatusGlyph(status: IssueStatus): React.ReactNode {
  switch (status) {
    case "ready":
      return <ReadyIcon />;
    case "in-progress":
      return <InProgressIcon />;
    case "review-needed":
      return <ReviewNeededIcon />;
    case "done":
      return <DoneIcon />;
    case "rejected":
      return <RejectIcon />;
    default:
      return <span className="draft-dot" />;
  }
}

function statusCssKey(status: IssueStatus): string {
  return status || "draft";
}

export const StatusMenuButton: React.FC<{
  state: AppViewState;
  row: VisibleTreeRow;
}> = observer(({ state, row }) => {
  const { item } = row;
  const isFolder = item.nodeKind === "folder";

  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!menuOpen || !btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const menuW = 168;
    const estH = isFolder ? 84 : 216;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left;
    if (left + menuW > vw - 8) left = Math.max(8, rect.right - menuW);
    let top = rect.bottom + 4;
    if (top + estH > vh - 8) top = Math.max(8, rect.top - estH - 4);
    setMenuPos({ top, left });
  }, [menuOpen, isFolder]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current?.contains(target) || btnRef.current?.contains(target)) {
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

  const currentStatus: IssueStatus = isFolder ? (item.isDone ? "done" : "") : item.status;
  const isSubtle = isFolder
    ? !item.isDone
    : currentStatus === "" && !row.reviewable;

  const currentLabel = isFolder
    ? item.isDone
      ? "Done"
      : "Open"
    : STATUS_LABELS[currentStatus];

  const handleSelectIssueStatus = (next: IssueStatus) => {
    setMenuOpen(false);
    if (next === "done" && item.isPeriodicSelf) {
      treeActions.toggleDoneItem(state, item.id);
      return;
    }
    if (next === currentStatus) return;
    treeActions.setIssueStatus(state, item.id, next);
  };

  const handleSelectFolderDone = (done: boolean) => {
    setMenuOpen(false);
    if (done === item.isDone) return;
    treeActions.setDoneState(state, item.id, done);
  };

  const menu =
    menuOpen && menuPos
      ? createPortal(
          <div
            ref={menuRef}
            className="status-menu"
            role="menu"
            style={{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
          >
            {isFolder ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className={`status-menu-item ${!item.isDone ? "active" : ""}`}
                  onClick={() => handleSelectFolderDone(false)}
                >
                  <span className="status-menu-icon state-folder-open">
                    <ReadyIcon />
                  </span>
                  <span className="status-menu-label">Open</span>
                  {!item.isDone && <span className="status-menu-check">✓</span>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={`status-menu-item ${item.isDone ? "active" : ""}`}
                  onClick={() => handleSelectFolderDone(true)}
                >
                  <span className="status-menu-icon state-done">
                    <DoneIcon />
                  </span>
                  <span className="status-menu-label">Done</span>
                  {item.isDone && <span className="status-menu-check">✓</span>}
                </button>
              </>
            ) : (
              ISSUE_STATUS_OPTIONS.map((opt) => {
                const isActive = opt.value === currentStatus;
                const label =
                  opt.value === "done" && item.isPeriodicSelf
                    ? "Complete cycle"
                    : opt.label;
                return (
                  <React.Fragment key={opt.cssKey}>
                    {opt.sepBefore && <div className="status-menu-sep" />}
                    <button
                      type="button"
                      role="menuitem"
                      className={`status-menu-item ${isActive ? "active" : ""} ${
                        opt.danger ? "danger" : ""
                      }`}
                      onClick={() => handleSelectIssueStatus(opt.value)}
                    >
                      <span className={`status-menu-icon state-${opt.cssKey}`}>
                        {renderStatusGlyph(opt.value)}
                      </span>
                      <span className="status-menu-label">{label}</span>
                      {isActive && <span className="status-menu-check">✓</span>}
                    </button>
                  </React.Fragment>
                );
              })
            )}
          </div>,
          document.body
        )
      : null;

  const triggerStateCls = isFolder
    ? item.isDone
      ? "state-done"
      : "state-folder-open"
    : `state-${statusCssKey(currentStatus)}`;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={[
          "status-menu-btn",
          triggerStateCls,
          isSubtle ? "is-subtle" : "",
          menuOpen ? "menu-open" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        title={`${currentLabel} — click to change status`}
        aria-label={`Status: ${currentLabel}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          setMenuOpen((prev) => !prev);
        }}
      >
        {isFolder ? (item.isDone ? <DoneIcon /> : <ReadyIcon />) : renderStatusGlyph(currentStatus)}
      </button>
      {menu}
    </>
  );
});
