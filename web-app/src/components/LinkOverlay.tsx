import React, { useEffect, useRef } from "react";
import {
  AnchorGeometry,
  LinkOverlayService,
  OverlayLink,
  OverlayLinkKind,
  SimpleRect,
} from "../services/LinkOverlayService";

const SVG_NS = "http://www.w3.org/2000/svg";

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

const MARKER_KINDS: readonly OverlayLinkKind[] = [
  "replace",
  "insert",
  "move",
  "tree-insert",
  "tree-update",
  "tree-delete",
];

function anchorPointX(
  geom: AnchorGeometry,
  fallbackSide: "left" | "right" | "center",
  rootLeft: number,
  vpRect: SimpleRect | null
): number {
  const r = geom.rect;
  if (!r) {
    if (!vpRect) return 0;
    const side = geom.attachSide ?? fallbackSide;
    if (side === "left") return vpRect.left - rootLeft + 4;
    if (side === "right") return vpRect.right - rootLeft - 4;
    return (vpRect.left + vpRect.right) / 2 - rootLeft;
  }
  const side = geom.attachSide ?? fallbackSide;
  const raw =
    side === "left"
      ? r.left - rootLeft
      : side === "right"
        ? r.right - rootLeft
        : (r.left + r.right) / 2 - rootLeft;
  if (!vpRect) return raw;
  return clamp(raw, vpRect.left - rootLeft + 4, vpRect.right - rootLeft - 4);
}

interface LinkOverlayProps {
  service: LinkOverlayService;
  containerRef: React.RefObject<HTMLDivElement | null>;
  links: OverlayLink[];
  activeGroupId: string | null;
}

/**
 * Pane-agnostic SVG connector overlay.
 * Reads geometry exclusively through LinkOverlayService AnchorProviders —
 * never inspects sibling pane DOM structures.
 */
export const LinkOverlay: React.FC<LinkOverlayProps> = ({
  service,
  containerRef,
  links,
  activeGroupId,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const rafRef = useRef<number>(0);
  const linksRef = useRef<OverlayLink[]>(links);
  const activeRef = useRef<string | null>(activeGroupId);
  linksRef.current = links;
  activeRef.current = activeGroupId;

  // Fast-path hover highlight toggle without recomputing path geometry
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const active = activeGroupId;
    for (const path of svg.querySelectorAll<SVGPathElement>("path[data-group]")) {
      path.classList.toggle("active", Boolean(active && path.dataset.group === active));
    }
    for (const dot of svg.querySelectorAll<SVGCircleElement>("circle[data-group]")) {
      dot.classList.toggle("active", Boolean(active && dot.dataset.group === active));
    }
  }, [activeGroupId]);

  useEffect(() => {
    const container = containerRef.current;
    const svg = svgRef.current;
    if (!container || !svg) return;

    const draw = () => {
      const rootRect = container.getBoundingClientRect();
      if (rootRect.width <= 0 || rootRect.height <= 0) {
        svg.replaceChildren();
        return;
      }
      svg.setAttribute("viewBox", `0 0 ${rootRect.width} ${rootRect.height}`);

      const currentLinks = linksRef.current;
      if (currentLinks.length === 0) {
        svg.replaceChildren();
        return;
      }

      const defs = svgEl("defs");
      for (const kind of MARKER_KINDS) {
        const marker = svgEl("marker", {
          id: `tandem-head-${kind}`,
          viewBox: "0 0 8 8",
          refX: 7,
          refY: 4,
          markerWidth: 7,
          markerHeight: 7,
          orient: "auto-start-reverse",
        });
        marker.append(svgEl("path", { d: "M 0 1 L 7 4 L 0 7 z", class: `tandem-arrow-head ${kind}` }));
        defs.append(marker);
      }

      // Create per-pane clip paths for same-pane arcs
      const clipPaneIds = new Set<string>();
      for (const link of currentLinks) {
        if (link.clipPane) clipPaneIds.add(link.clipPane);
      }
      for (const paneId of clipPaneIds) {
        const vp = service.getProvider(paneId)?.getViewportRect();
        if (!vp) continue;
        const clip = svgEl("clipPath", { id: `tandem-clip-${paneId}` });
        clip.append(
          svgEl("rect", {
            x: vp.left - rootRect.left,
            y: vp.top - rootRect.top,
            width: Math.max(0, vp.width),
            height: Math.max(0, vp.height),
          })
        );
        defs.append(clip);
      }

      const samePaneGroups = new Map<string, SVGGElement>();
      const connGroup = svgEl("g");
      const activeGroup = activeRef.current;

      for (const link of currentLinks) {
        const fromProvider = service.getProvider(link.from.pane);
        const toProvider = service.getProvider(link.to.pane);
        if (!fromProvider || !toProvider) continue;

        const fromVp = fromProvider.getViewportRect();
        const toVp = toProvider.getViewportRect();
        if (!fromVp || !toVp || fromVp.width <= 0 || toVp.width <= 0) continue;

        const fromGeom = fromProvider.measureAnchor(link.from.key);
        const toGeom = toProvider.measureAnchor(link.to.key);
        if (!fromGeom || !toGeom) continue;

        const isActive = Boolean(activeGroup && link.groupId === activeGroup);

        if (link.routing === "same-pane-arc") {
          if (!fromGeom.rect || !toGeom.rect) continue;
          const vpLeft = toVp.left - rootRect.left;
          const vpRight = toVp.right - rootRect.left;
          const vpTop = toVp.top - rootRect.top;
          const vpBottom = toVp.bottom - rootRect.top;

          const sx = clamp(
            (fromGeom.rect.left + fromGeom.rect.right) / 2 - rootRect.left,
            vpLeft + 16,
            vpRight - 16
          );
          const sy = (fromGeom.rect.top + fromGeom.rect.bottom) / 2 - rootRect.top;
          const dx = clamp(
            (toGeom.rect.left + toGeom.rect.right) / 2 - rootRect.left,
            vpLeft + 16,
            vpRight - 16
          );
          const dy = (toGeom.rect.top + toGeom.rect.bottom) / 2 - rootRect.top;

          if (Math.max(sy, dy) < vpTop - 40 || Math.min(sy, dy) > vpBottom + 40) continue;

          const spanY = Math.abs(dy - sy);
          const bow = clamp(spanY * 0.35, 28, (vpRight - vpLeft) * 0.32);
          const midX = (vpLeft + vpRight) / 2;
          const cx = clamp(Math.max(sx, dx, midX) + bow, vpLeft + 24, vpRight - 10);
          const cy = (sy + dy) / 2;
          const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${dx.toFixed(1)} ${dy.toFixed(1)}`;

          const clipKey = link.clipPane ?? link.to.pane;
          let g = samePaneGroups.get(clipKey);
          if (!g) {
            g = svgEl("g", { "clip-path": `url(#tandem-clip-${clipKey})` });
            samePaneGroups.set(clipKey, g);
          }
          g.append(
            svgEl("path", {
              d,
              class: `tandem-arrow ${link.kind} same-pane${isActive ? " active" : ""}`,
              "data-group": link.groupId,
              "marker-end": `url(#tandem-head-${link.kind})`,
            })
          );
          continue;
        }

        // Cross-pane connector: skip if source card is scrolled out of its viewport
        if (fromGeom.visibility !== "visible" || !fromGeom.rect) continue;

        const x1 = anchorPointX(fromGeom, "center", rootRect.left, fromVp);
        const y1 = clamp(
          (fromGeom.rect.top + fromGeom.rect.bottom) / 2 - rootRect.top,
          fromVp.top - rootRect.top + 6,
          fromVp.bottom - rootRect.top - 6
        );

        const toVpTop = toVp.top - rootRect.top;
        const toVpBottom = toVp.bottom - rootRect.top;
        const toVpLeft = toVp.left - rootRect.left;
        const toVpRight = toVp.right - rootRect.left;

        const isVisibleOrCollapsed =
          (toGeom.visibility === "visible" || toGeom.visibility === "collapsed") &&
          toGeom.rect !== null;

        if (isVisibleOrCollapsed && toGeom.rect) {
          const x2 = anchorPointX(toGeom, "center", rootRect.left, toVp);
          const y2 = clamp(
            (toGeom.rect.top + toGeom.rect.bottom) / 2 - rootRect.top,
            toVpTop + 4,
            toVpBottom - 4
          );

          // GR-style monotonic quadratic parabola: leaves card center horizontally and sweeps into target center
          const cx = (x1 + x2) / 2;
          const cy = y1;
          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;

          const cls = [
            "tandem-arrow",
            link.kind,
            toGeom.visibility === "collapsed" ? "dashed" : "",
            isActive ? "active" : "",
          ]
            .filter(Boolean)
            .join(" ");

          connGroup.append(
            svgEl("path", {
              d,
              class: cls,
              "data-group": link.groupId,
              "marker-end": `url(#tandem-head-${link.kind})`,
            })
          );
        } else {
          // Target is scrolled above/below its viewport: clipped line toward target center
          const rawX2 = toGeom.rect
            ? anchorPointX(toGeom, "center", rootRect.left, toVp)
            : (toVpLeft + toVpRight) / 2;
          const rawY2 = toGeom.rect
            ? (toGeom.rect.top + toGeom.rect.bottom) / 2 - rootRect.top
            : toGeom.visibility === "above"
              ? toVpTop - 40
              : toVpBottom + 40;
          const edgeY = toGeom.visibility === "above" || rawY2 < toVpTop ? toVpTop + 3 : toVpBottom - 3;
          const t = rawY2 !== y1 ? clamp((edgeY - y1) / (rawY2 - y1), 0.05, 1) : 1;
          const clipX = clamp(x1 + (rawX2 - x1) * t, toVpLeft + 8, toVpRight - 8);
          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${clipX.toFixed(1)} ${edgeY.toFixed(1)}`;
          connGroup.append(
            svgEl("path", {
              d,
              class: `tandem-arrow ${link.kind} clipped${isActive ? " active" : ""}`,
              "data-group": link.groupId,
            })
          );
        }
      }

      svg.replaceChildren(defs, ...samePaneGroups.values(), connGroup);
    };

    const scheduleDraw = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        draw();
      });
    };

    scheduleDraw();

    const unsubService = service.subscribe(scheduleDraw);
    window.addEventListener("resize", scheduleDraw, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleDraw);
      ro.observe(container);
    }

    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      unsubService();
      window.removeEventListener("resize", scheduleDraw);
      if (ro) ro.disconnect();
    };
  }, [service, containerRef, links]);

  return <svg ref={svgRef} className="tandem-link-overlay" aria-hidden="true" />;
};
