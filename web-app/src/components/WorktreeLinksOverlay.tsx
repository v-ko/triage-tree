import React, { useEffect, useRef } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {}
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

const FALLBACK_SLOT_PALETTE = ["#d97706", "#0284c7", "#7c3aed", "#059669", "#db2777"];

function readSlotPalette(): string[] {
  return FALLBACK_SLOT_PALETTE.map((fallback, idx) =>
    triage.theme.readCssVar(`--wt-arc-${idx}`, fallback)
  );
}

interface WorktreeLinksOverlayProps {
  state: AppViewState;
  stageRef: React.RefObject<HTMLDivElement | null>;
  paneRef: React.RefObject<HTMLDivElement | null>;
}

/**
 * Draws smooth arced SVG connectors between each locked worktree badge in a Project row
 * and its active lock-holding issue row (or collapsed ancestor when hidden).
 */
export const WorktreeLinksOverlay: React.FC<WorktreeLinksOverlayProps> = observer(
  ({ state, stageRef, paneRef }) => {
    const svgRef = useRef<SVGSVGElement | null>(null);
    const rafRef = useRef<number>(0);

    const lockedSlots = Array.from(state.worktreeSlotsById.values())
      .filter((s) => Boolean(s.activeIssueId))
      .sort((a, b) => (a.isPrimary === b.isPrimary ? a.rank - b.rank : a.isPrimary ? -1 : 1));

    const slotSig = lockedSlots
      .map(
        (s) =>
          `${s.id}:${s.projectId}:${s.activeIssueId}:${s.label}:${state.getQueuedActionsForSlot(s.id).length}`
      )
      .join("|");
    const rowSig = state.visibleTreeRows
      .map(
        (r) =>
          `${r.item.id}:${r.depth}:${r.isCollapsed ? 1 : 0}:${state.getAgentsForNode(r.item.id).length}:${r.item.status}`
      )
      .join("|");
    const layoutSig = `${state.themeResolvedMode}:${state.sidePane}:${state.bufferWidth}:${state.detailId ?? ""}:${state.hidePrivate}:${slotSig}:${rowSig}`;

    useEffect(() => {
      const stage = stageRef.current;
      const pane = paneRef.current;
      const svg = svgRef.current;
      if (!stage || !pane || !svg) return;

      const draw = () => {
        const stageRect = stage.getBoundingClientRect();
        const paneRect = pane.getBoundingClientRect();
        if (stageRect.width <= 0 || stageRect.height <= 0 || lockedSlots.length === 0) {
          svg.replaceChildren();
          return;
        }

        const paneLeft = paneRect.left - stageRect.left;
        const paneTop = paneRect.top - stageRect.top;
        const paneWidth = Math.max(0, paneRect.width);
        const paneHeight = Math.max(0, paneRect.height);

        svg.setAttribute("viewBox", `0 0 ${stageRect.width} ${stageRect.height}`);

        const defs = svgEl("defs");
        const clip = svgEl("clipPath", { id: "wt-links-pane-clip" });
        clip.append(
          svgEl("rect", {
            x: Math.max(0, paneLeft),
            y: Math.max(0, paneTop),
            width: paneWidth,
            height: paneHeight,
          })
        );
        defs.append(clip);

        const g = svgEl("g", { "clip-path": "url(#wt-links-pane-clip)" });
        const visibleIds = new Set(state.visibleTreeRows.map((r) => r.item.id));

        const findTargetRow = (
          issueId: string
        ): { el: HTMLElement; collapsed: boolean } | null => {
          if (visibleIds.has(issueId)) {
            const direct = pane.querySelector<HTMLElement>(
              `.row[data-id="${CSS.escape(issueId)}"]`
            );
            if (direct) return { el: direct, collapsed: false };
          }
          // Walk up ancestors to find collapsed container row
          let cur = state.getTreeNode(issueId);
          const seen = new Set<string>();
          while (cur && !seen.has(cur.id)) {
            seen.add(cur.id);
            if (visibleIds.has(cur.id)) {
              const anc = pane.querySelector<HTMLElement>(
                `.row[data-id="${CSS.escape(cur.id)}"]`
              );
              if (anc) return { el: anc, collapsed: true };
            }
            cur = state.getTreeNode(cur.parentId);
          }
          return null;
        };

        const slotPalette = readSlotPalette();
        const dotFill = triage.theme.readCssVar("--bg", "#ffffff");

        lockedSlots.forEach((slot, idx) => {
          const activeId = slot.activeIssueId;
          if (!activeId) return;
          if (state.hidePrivate && state.isEffectivelyPrivate(activeId)) return;

          const badgeEl = pane.querySelector<HTMLElement>(
            `[data-worktree-badge-id="${CSS.escape(slot.id)}"]`
          );
          const target = findTargetRow(activeId);
          if (!badgeEl || !target) return;

          // If target collapsed all the way onto the Project row itself, no arc needed
          const targetRowId = target.el.getAttribute("data-id");
          if (targetRowId === slot.projectId) return;

          const badgeRect = badgeEl.getBoundingClientRect();
          const targetMain =
            target.el.querySelector<HTMLElement>(".row-main") ?? target.el;
          const targetMainRect = targetMain.getBoundingClientRect();
          const targetAnchorEl =
            target.el.querySelector<HTMLElement>(".row-assignee-slot") ??
            target.el.querySelector<HTMLElement>(".row-status-controls") ??
            target.el.querySelector<HTMLElement>(".row-title") ??
            targetMain;
          const anchorRect = targetAnchorEl.getBoundingClientRect();

          const x1 = badgeRect.right - stageRect.left + 2;
          const y1 = (badgeRect.top + badgeRect.bottom) / 2 - stageRect.top;

          const rightLimit = targetMainRect.right - stageRect.left - 8;
          const x2 = clamp(anchorRect.right - stageRect.left + 6, paneLeft + 40, rightLimit);
          const y2 = (targetMainRect.top + targetMainRect.bottom) / 2 - stageRect.top;

          // Skip if both endpoints are completely outside the scroll viewport
          const viewTop = paneTop - 16;
          const viewBottom = paneTop + paneHeight + 16;
          if ((y1 < viewTop && y2 < viewTop) || (y1 > viewBottom && y2 > viewBottom)) {
            return;
          }

          const dy = Math.abs(y2 - y1);
          const bow = clamp(18 + dy * 0.22, 20, 64);
          const railX = clamp(Math.max(x1, x2) + bow, Math.max(x1, x2) + 12, rightLimit);

          const color = slot.isPrimary
            ? slotPalette[0]
            : slotPalette[1 + (idx % (slotPalette.length - 1))];

          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${railX.toFixed(1)} ${y1.toFixed(1)}, ${railX.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;

          g.append(
            svgEl("path", {
              d,
              fill: "none",
              stroke: color,
              "stroke-width": target.collapsed ? 1.5 : 1.75,
              "stroke-opacity": target.collapsed ? 0.45 : 0.62,
              "stroke-linecap": "round",
              ...(target.collapsed ? { "stroke-dasharray": "4 3" } : {}),
            })
          );

          g.append(
            svgEl("circle", {
              cx: x1.toFixed(1),
              cy: y1.toFixed(1),
              r: 2.6,
              fill: color,
              "fill-opacity": 0.85,
            })
          );

          g.append(
            svgEl("circle", {
              cx: x2.toFixed(1),
              cy: y2.toFixed(1),
              r: 3.2,
              fill: dotFill,
              stroke: color,
              "stroke-width": 1.8,
              "stroke-opacity": 0.9,
            })
          );
        });

        svg.replaceChildren(defs, g);
      };

      const scheduleDraw = () => {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(draw);
      };

      scheduleDraw();
      pane.addEventListener("scroll", scheduleDraw, { passive: true });
      const ro = new ResizeObserver(scheduleDraw);
      ro.observe(stage);
      ro.observe(pane);

      return () => {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        pane.removeEventListener("scroll", scheduleDraw);
        ro.disconnect();
      };
    }, [layoutSig, state, stageRef, paneRef]);

    return (
      <svg
        ref={svgRef}
        className="worktree-links-overlay"
        aria-hidden="true"
      />
    );
  }
);
