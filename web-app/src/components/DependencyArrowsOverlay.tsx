import React, { useEffect, useRef } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { resolveDependencyRowTarget } from "../model/taskLogic";

const SVG_NS = "http://www.w3.org/2000/svg";

// Controls how deeply arcs bow leftward inside the Excel select gutter relative to vertical span
const ARC_FACTOR = 0.45;
const MIN_BOW = 22;
const END_BADGE_RADIUS = 7.5;

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {}
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

interface DependencyArrowsOverlayProps {
  state: AppViewState;
  stageRef: React.RefObject<HTMLDivElement | null>;
  paneRef: React.RefObject<HTMLDivElement | null>;
}

/**
 * Guided-Review-style SVG overlay confined to the left Excel selection gutter:
 * - Red curved connectors starting at each blocker (small dot, morphs to × on hover to unlink)
 *   and arriving at a blocked icon badge (⊘) on the selected/blocked item itself.
 * - Green curved connectors starting at the selected item (small dot) and arriving at a
 *   play/unblock icon badge (▶) on each target it unblocks (morphs to × on hover to unlink).
 * - Live dashed preview arc while in click-to-link mode.
 */
export const DependencyArrowsOverlay: React.FC<DependencyArrowsOverlayProps> = observer(
  ({ state, stageRef, paneRef }) => {
    const svgRef = useRef<SVGSVGElement | null>(null);
    const rafRef = useRef<number>(0);

    const focalId = state.focalItemId;
    const isHiddenDep = (id: string) =>
      state.isEffectivelyArchived(id) ||
      (state.hidePrivate && state.isEffectivelyPrivate(id));
    const blockerIds = focalId
      ? state.getDependsOnIds(focalId).filter((id) => !isHiddenDep(id))
      : [];
    const dependantIds = focalId
      ? state.getDependantIds(focalId).filter((id) => !isHiddenDep(id))
      : [];
    const linking = state.linkingDep;
    const hoveredDepId = state.hoveredDepId;
    const rowSignature = state.visibleTreeRows
      .map(
        (r) =>
          `${r.item.id}:${r.depth}:${r.item.title}:${r.blockerCount}:${r.dependantCount}:${r.item.isDone}`
      )
      .join("|");
    const layoutSignature = `${state.reviewMode}:${state.reviewId}:${state.hidePrivate}:${state.sidePane}:${state.bufferWidth}:${state.detailId}:${blockerIds.join(",")}:${dependantIds.join(",")}:${linking?.itemId ?? ""}:${linking?.mode ?? ""}:${hoveredDepId ?? ""}`;

    useEffect(() => {
      const stage = stageRef.current;
      const pane = paneRef.current;
      const svg = svgRef.current;
      if (!stage || !pane || !svg) return;

      const draw = () => {
        const stageRect = stage.getBoundingClientRect();
        const paneRect = pane.getBoundingClientRect();
        if (stageRect.width <= 0 || stageRect.height <= 0) {
          svg.replaceChildren();
          return;
        }

        const paneTop = paneRect.top - stageRect.top;
        const paneBottom = paneRect.bottom - stageRect.top;
        const paneHeight = Math.max(0, paneBottom - paneTop);

        svg.setAttribute("viewBox", `0 0 ${stageRect.width} ${stageRect.height}`);

        if (!focalId) {
          svg.replaceChildren();
          return;
        }

        const focalRow = pane.querySelector<HTMLElement>(
          `.row[data-id="${CSS.escape(focalId)}"]`
        );
        if (!focalRow) {
          svg.replaceChildren();
          return;
        }

        const focalGutter = focalRow.querySelector<HTMLElement>(".row-select-col") ?? focalRow;
        const gutterRect = focalGutter.getBoundingClientRect();
        const gutterLeft = gutterRect.left - stageRect.left;
        const gutterRight = gutterRect.right - stageRect.left;
        const gutterWidth = Math.max(16, gutterRight - gutterLeft);

        // Anchor along the inner-right border of the Excel select column
        const startAnchorX = gutterRight - 5;
        const badgeCenterX = gutterRight - 10;
        const farEndX = badgeCenterX - END_BADGE_RADIUS;
        const maxBow = Math.max(MIN_BOW, (startAnchorX - (gutterLeft + 4)) * 2);

        const visibleRowIds = new Set(state.visibleTreeRows.map((r) => r.item.id));
        const findTargetRowY = (
          targetId: string
        ): { y: number; offscreen: boolean; viaCollapsed: boolean } | null => {
          const resolved = resolveDependencyRowTarget(targetId, {
            getNode: (id) => state.getTreeNode(id),
            visibleRowIds,
            collapsedIds: state.collapsedIds,
            hidePrivate: state.hidePrivate,
          });
          if (!resolved) return null;
          const rowEl = pane.querySelector<HTMLElement>(
            `.row[data-id="${CSS.escape(resolved.rowId)}"]`
          );
          if (!rowEl) return null;
          const cellEl = rowEl.querySelector<HTMLElement>(".row-select-col") ?? rowEl;
          const cr = cellEl.getBoundingClientRect();
          const y = (cr.top + cr.bottom) / 2 - stageRect.top;
          const offscreen = y < paneTop + 2 || y > paneBottom - 2;
          return { y, offscreen, viaCollapsed: resolved.viaCollapsed };
        };

        const resolvedBlockers = blockerIds
          .map((depId) => {
            const target = findTargetRowY(depId);
            return target ? { depId, target } : null;
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

        const resolvedDependants = dependantIds
          .map((nextId) => {
            const target = findTargetRowY(nextId);
            return target ? { nextId, target } : null;
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

        const rawFocalY = (gutterRect.top + gutterRect.bottom) / 2 - stageRect.top;
        const focalVisible = rawFocalY >= paneTop - 2 && rawFocalY <= paneBottom + 2;
        const hasBoth = resolvedBlockers.length > 0 && resolvedDependants.length > 0;
        const focalInY = clamp(rawFocalY + (hasBoth ? -5 : 0), paneTop + 4, paneBottom - 4);
        const focalOutY = clamp(rawFocalY + (hasBoth ? 8 : 0), paneTop + 4, paneBottom - 4);
        const focalTitle = state.getTreeNode(focalId)?.title || "";

        const defs = svgEl("defs");
        const clip = svgEl("clipPath", { id: "dep-gutter-clip" });
        clip.append(
          svgEl("rect", {
            x: Math.max(0, gutterLeft),
            y: paneTop,
            width: gutterWidth + 4,
            height: paneHeight,
          })
        );
        defs.append(clip);

        const group = svgEl("g", { "clip-path": "url(#dep-gutter-clip)" });
        const controlsGroup = svgEl("g", { "clip-path": "url(#dep-gutter-clip)" });

        const appendBlockerStartDot = (
          y: number,
          depId: string,
          isResolved: boolean,
          onDelete: () => void
        ) => {
          const g = svgEl("g", {
            class: `dep-start-del blocker${isResolved ? " resolved" : ""}${
              hoveredDepId === depId ? " active" : ""
            }`,
            transform: `translate(${startAnchorX.toFixed(1)}, ${y.toFixed(1)})`,
            role: "button",
            "aria-label": "Remove blocker dependency",
          });
          const title = svgEl("title");
          title.textContent = focalTitle
            ? `Blocks "${focalTitle}"\nClick to remove link`
            : "Blocks selected item\nClick to remove link";
          g.append(title);
          g.append(svgEl("circle", { cx: 0, cy: 0, r: 8, class: "dep-start-hit" }));
          g.append(svgEl("circle", { cx: 0, cy: 0, r: 3, class: "dep-start-dot" }));
          g.append(svgEl("circle", { cx: 0, cy: 0, r: 6.5, class: "dep-start-del-bg" }));
          g.append(
            svgEl("path", {
              d: "M -2.5 -2.5 L 2.5 2.5 M 2.5 -2.5 L -2.5 2.5",
              class: "dep-end-del-x",
            })
          );

          g.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          g.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            onDelete();
          });
          g.addEventListener("mouseenter", () => {
            treeActions.setHoveredDepId(state, depId);
          });
          g.addEventListener("mouseleave", () => {
            if (state.hoveredDepId === depId) {
              treeActions.setHoveredDepId(state, null);
            }
          });
          controlsGroup.append(g);
        };

        const appendFocalBlockedBadge = (
          y: number,
          allResolved: boolean,
          drawnBlockerIds: string[]
        ) => {
          const isActive = Boolean(hoveredDepId && drawnBlockerIds.includes(hoveredDepId));
          const g = svgEl("g", {
            class: `dep-focal-badge blocker${allResolved ? " resolved" : ""}${
              isActive ? " active" : ""
            }`,
            transform: `translate(${badgeCenterX.toFixed(1)}, ${y.toFixed(1)})`,
            "aria-label": "Blocked by these items",
          });
          const blockerNames = drawnBlockerIds
            .map((id) => state.getTreeNode(id)?.title)
            .filter(Boolean);
          const title = svgEl("title");
          title.textContent = blockerNames.length
            ? `Blocked by these items:\n${blockerNames.map((t) => `• ${t}`).join("\n")}`
            : "Blocked by these items";
          g.append(title);
          g.append(svgEl("circle", { cx: 0, cy: 0, r: END_BADGE_RADIUS, class: "dep-end-del-bg" }));

          const iconGroup = svgEl("g", { class: "dep-end-icon" });
          iconGroup.append(svgEl("circle", { cx: 0, cy: 0, r: 3.6, class: "dep-end-icon-stroke" }));
          iconGroup.append(
            svgEl("line", {
              x1: -2.5,
              y1: -2.5,
              x2: 2.5,
              y2: 2.5,
              class: "dep-end-icon-stroke",
            })
          );
          g.append(iconGroup);

          g.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          g.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          controlsGroup.append(g);
        };

        const appendNextEndBadge = (
          y: number,
          targetId: string,
          onDelete: () => void
        ) => {
          const g = svgEl("g", {
            class: `dep-end-del next${hoveredDepId === targetId ? " active" : ""}`,
            transform: `translate(${badgeCenterX.toFixed(1)}, ${y.toFixed(1)})`,
            role: "button",
            "aria-label": "Unblocked by selected item (remove dependency)",
          });
          const title = svgEl("title");
          title.textContent = focalTitle
            ? `Unblocked by selected item ("${focalTitle}")\nClick to remove link`
            : "Unblocked by selected item\nClick to remove link";
          g.append(title);
          g.append(svgEl("circle", { cx: 0, cy: 0, r: END_BADGE_RADIUS, class: "dep-end-del-bg" }));

          // Semantic resting icon: play triangle (▶) on the item unblocked by the selected item
          const iconGroup = svgEl("g", { class: "dep-end-icon" });
          iconGroup.append(
            svgEl("polygon", {
              points: "-2.2,-3.2 3.4,0 -2.2,3.2",
              class: "dep-end-icon-fill",
            })
          );
          g.append(iconGroup);

          // Hover delete glyph (×)
          g.append(
            svgEl("path", {
              d: "M -2.7 -2.7 L 2.7 2.7 M 2.7 -2.7 L -2.7 2.7",
              class: "dep-end-del-x",
            })
          );

          g.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          g.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            onDelete();
          });
          g.addEventListener("mouseenter", () => {
            treeActions.setHoveredDepId(state, targetId);
          });
          g.addEventListener("mouseleave", () => {
            if (state.hoveredDepId === targetId) {
              treeActions.setHoveredDepId(state, null);
            }
          });
          controlsGroup.append(g);
        };

        const appendGutterArc = (opts: {
          sx: number;
          sy: number;
          dx: number;
          dy: number;
          kind: "blocker" | "next";
          isHighlighted: boolean;
          isResolved?: boolean;
          isDashed?: boolean;
          isClipped?: boolean;
          targetId: string;
        }) => {
          const { sx, sy, dx, dy, kind, isHighlighted, isResolved, isDashed, isClipped, targetId } =
            opts;

          if (Math.abs(dy - sy) < 1) return;

          const startY = clamp(sy, paneTop + 3, paneBottom - 3);
          const endY = clamp(dy, paneTop + 3, paneBottom - 3);
          const startX = sy < paneTop + 2 || sy > paneBottom - 2 ? startAnchorX - 10 : sx;
          const endX = dy < paneTop + 2 || dy > paneBottom - 2 ? startAnchorX - 10 : dx;

          const spanY = Math.abs(dy - sy);
          const bow = clamp(spanY * ARC_FACTOR, MIN_BOW, maxBow);
          const minCx = 2 * (gutterLeft + 4) - (startX + endX) / 2;
          const cx = Math.max(minCx, Math.min(startX, endX) - bow * 0.85);
          const cy = (startY + endY) / 2;

          const d = `M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;

          const cls = [
            "dep-arrow",
            kind,
            isHighlighted ? "active" : "",
            isResolved ? "resolved" : "",
            isDashed || isClipped ? "dashed" : "",
          ]
            .filter(Boolean)
            .join(" ");

          group.append(
            svgEl("path", {
              d,
              class: cls,
              "data-target-id": targetId,
            })
          );
        };

        // 1. Red blocker arcs: start at each blocker row -> arrive at blocked (⊘) badge on selected row
        const drawnBlockerCount = resolvedBlockers.length;
        let allBlockersResolved = true;
        for (const { depId, target } of resolvedBlockers) {
          const isResolved = state.isEffectivelyDone(depId);
          if (!isResolved) allBlockersResolved = false;
          const showStartDot = !target.offscreen && !target.viaCollapsed;
          appendGutterArc({
            sx: startAnchorX,
            sy: target.y,
            dx: focalVisible ? farEndX : startAnchorX,
            dy: focalInY,
            kind: "blocker",
            isHighlighted: hoveredDepId === depId,
            isResolved,
            isDashed: target.viaCollapsed,
            isClipped: target.offscreen || !focalVisible,
            targetId: depId,
          });
          if (showStartDot) {
            appendBlockerStartDot(target.y, depId, isResolved, () => {
              treeActions.removeDependency(state, focalId, depId);
            });
          }
        }
        if (focalVisible && drawnBlockerCount > 0) {
          appendFocalBlockedBadge(
            focalInY,
            allBlockersResolved,
            resolvedBlockers.map((b) => b.depId)
          );
        }

        // 2. Green next-step arcs: start at selected row -> arrive at unblock (▶) badge on each target row
        const drawnNextCount = resolvedDependants.length;
        for (const { nextId, target } of resolvedDependants) {
          const showBadge = !target.offscreen && !target.viaCollapsed;
          appendGutterArc({
            sx: startAnchorX,
            sy: focalOutY,
            dx: showBadge ? farEndX : startAnchorX,
            dy: target.y,
            kind: "next",
            isHighlighted: hoveredDepId === nextId,
            isDashed: target.viaCollapsed,
            isClipped: target.offscreen || !focalVisible,
            targetId: nextId,
          });
          if (showBadge) {
            appendNextEndBadge(target.y, nextId, () => {
              treeActions.removeDependency(state, nextId, focalId);
            });
          }
        }

        // 3. Green start anchor dot on selected row when outgoing next-step arcs are drawn
        if (focalVisible && drawnNextCount > 0) {
          group.append(
            svgEl("circle", {
              cx: startAnchorX,
              cy: focalOutY,
              r: 3,
              class: "dep-anchor-dot next",
            })
          );
        }

        // 4. Live dashed preview arc while picking a dependency in the tree
        if (linking && hoveredDepId && hoveredDepId !== linking.itemId) {
          const alreadyLinked =
            linking.mode === "depends-on"
              ? blockerIds.includes(hoveredDepId)
              : dependantIds.includes(hoveredDepId);
          if (!alreadyLinked) {
            const target = findTargetRowY(hoveredDepId);
            if (target) {
              if (linking.mode === "depends-on") {
                appendGutterArc({
                  sx: startAnchorX,
                  sy: target.y,
                  dx: focalVisible && drawnBlockerCount > 0 ? farEndX : startAnchorX,
                  dy: focalInY,
                  kind: "blocker",
                  isHighlighted: true,
                  isDashed: true,
                  isClipped: target.offscreen || !focalVisible,
                  targetId: hoveredDepId,
                });
              } else {
                appendGutterArc({
                  sx: startAnchorX,
                  sy: focalOutY,
                  dx: startAnchorX,
                  dy: target.y,
                  kind: "next",
                  isHighlighted: true,
                  isDashed: true,
                  isClipped: target.offscreen || !focalVisible,
                  targetId: hoveredDepId,
                });
              }
            }
          }
        }

        svg.replaceChildren(defs, group, controlsGroup);
      };

      const scheduleDraw = () => {
        if (rafRef.current) return;
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = 0;
          draw();
        });
      };

      scheduleDraw();

      pane.addEventListener("scroll", scheduleDraw, { passive: true });
      window.addEventListener("resize", scheduleDraw, { passive: true });

      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(scheduleDraw);
        ro.observe(stage);
        ro.observe(pane);
      }

      return () => {
        if (rafRef.current) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = 0;
        }
        pane.removeEventListener("scroll", scheduleDraw);
        window.removeEventListener("resize", scheduleDraw);
        if (ro) ro.disconnect();
      };
    }, [state, stageRef, paneRef, focalId, rowSignature, layoutSignature]);

    return <svg ref={svgRef} className="dep-arrows-overlay" aria-hidden="true" />;
  }
);
