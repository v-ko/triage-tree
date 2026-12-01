/**
 * Ephemeral spatial service bridging heterogeneous scrollable/pannable panes
 * (Tree, Buffer, Markdown Doc, future Canvas/Table) and the top-level SVG
 * LinkOverlay — without putting layout pixels into SivKit ViewState/Actions
 * and without coupling sibling views to each other's DOM internals.
 */

export interface SimpleRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export type AnchorVisibility = "visible" | "above" | "below" | "offscreen" | "collapsed";

export type AttachSide = "left" | "right" | "center";

export interface AnchorGeometry {
  rect: SimpleRect | null;
  visibility: AnchorVisibility;
  attachSide?: AttachSide;
}

export interface AnchorProvider {
  /** Visible clipping rectangle of this pane in client coordinates. */
  getViewportRect(): SimpleRect | null;
  /** Resolve a logical target key (e.g. "s1", "s1:left") to client-space geometry. */
  measureAnchor(targetKey: string): AnchorGeometry | null;
  /** Subscribe to scroll / resize / pan / zoom invalidations from this pane. */
  onLayoutInvalidated(cb: () => void): () => void;
  /** Optional: scroll/pan this pane to bring targetKey into view. */
  revealAnchor?(targetKey: string): void;
}

export interface OverlayEndpoint {
  pane: string;
  key: string;
}

export type OverlayLinkKind =
  | "replace"
  | "insert"
  | "move"
  | "tree-insert"
  | "tree-update"
  | "tree-delete";

export interface OverlayLink {
  id: string;
  groupId: string;
  from: OverlayEndpoint;
  to: OverlayEndpoint;
  kind: OverlayLinkKind;
  routing: "cross-pane" | "same-pane-arc";
  clipPane?: string;
}

export function domRectToSimple(r: DOMRect): SimpleRect {
  return {
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  };
}

export function unionElementRects(elements: readonly HTMLElement[]): SimpleRect | null {
  if (!elements.length) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const el of elements) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  if (!Number.isFinite(left)) {
    const first = elements[0].getBoundingClientRect();
    return domRectToSimple(first);
  }
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

export function classifyVerticalVisibility(
  rect: SimpleRect,
  viewport: SimpleRect,
  margin: number = 2
): AnchorVisibility {
  if (rect.bottom < viewport.top + margin) return "above";
  if (rect.top > viewport.bottom - margin) return "below";
  if (rect.right < viewport.left || rect.left > viewport.right) return "offscreen";
  return "visible";
}

/** Standard DOM scroll + ResizeObserver invalidation helper for scrollable panes. */
export function observeDomViewport(
  el: HTMLElement | null,
  cb: () => void
): () => void {
  if (!el) return () => {};
  el.addEventListener("scroll", cb, { passive: true });
  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(cb);
    ro.observe(el);
  }
  return () => {
    el.removeEventListener("scroll", cb);
    if (ro) ro.disconnect();
  };
}

export class LinkOverlayService {
  private _providers = new Map<string, AnchorProvider>();
  private _providerUnsubs = new Map<string, () => void>();
  private _listeners = new Set<() => void>();

  registerProvider(paneId: string, provider: AnchorProvider): () => void {
    this._providerUnsubs.get(paneId)?.();
    this._providers.set(paneId, provider);
    const unsub = provider.onLayoutInvalidated(() => this.notifyLayoutChanged());
    this._providerUnsubs.set(paneId, unsub);
    this.notifyLayoutChanged();

    return () => {
      if (this._providers.get(paneId) === provider) {
        this._providers.delete(paneId);
        this._providerUnsubs.get(paneId)?.();
        this._providerUnsubs.delete(paneId);
        this.notifyLayoutChanged();
      }
    };
  }

  getProvider(paneId: string): AnchorProvider | undefined {
    return this._providers.get(paneId);
  }

  reveal(paneId: string, targetKey: string): void {
    this._providers.get(paneId)?.revealAnchor?.(targetKey);
  }

  subscribe(listener: () => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  notifyLayoutChanged(): void {
    for (const listener of this._listeners) {
      listener();
    }
  }
}
