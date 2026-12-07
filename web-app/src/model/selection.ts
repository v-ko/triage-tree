export interface SelectionState {
  selectedId: string | null;
  selectedIds: Set<string>;
  rangeAnchorId: string | null;
  detailOpen: boolean;
}

export interface SetSingleSelectionOptions {
  openDetail?: boolean;
  rangeAnchor?: string | null;
}

export interface SetMultiSelectionOptions {
  primaryId?: string;
  rangeAnchor?: string | null;
  openDetail?: boolean;
}

/**
 * Clear all selection state and close the Properties panel.
 * Invariant: `detailOpen` is always false when nothing is selected.
 */
export function clearSelectionState(state: SelectionState): void {
  state.selectedId = null;
  state.selectedIds = new Set();
  state.rangeAnchorId = null;
  state.detailOpen = false;
}

/**
 * Select a single node. Preserves `detailOpen` unless `openDetail` is explicitly
 * specified, so an open Properties panel automatically tracks the new selection.
 */
export function setSingleSelection(
  state: SelectionState,
  id: string,
  opts?: SetSingleSelectionOptions
): void {
  state.selectedId = id;
  state.selectedIds = new Set([id]);
  state.rangeAnchorId = opts?.rangeAnchor !== undefined ? opts.rangeAnchor : id;
  if (opts?.openDetail !== undefined) {
    state.detailOpen = opts.openDetail;
  }
}

/**
 * Select one or more nodes, ensuring `selectedId` and `rangeAnchorId` stay members
 * of `selectedIds` and preserving `detailOpen` unless explicitly specified.
 */
export function setMultiSelection(
  state: SelectionState,
  ids: readonly string[],
  opts?: SetMultiSelectionOptions
): void {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) {
    clearSelectionState(state);
    return;
  }
  const next = new Set(unique);
  const primary = opts?.primaryId && next.has(opts.primaryId) ? opts.primaryId : unique[0];
  state.selectedIds = next;
  state.selectedId = primary;
  if (opts?.rangeAnchor !== undefined) {
    state.rangeAnchorId = opts.rangeAnchor && next.has(opts.rangeAnchor) ? opts.rangeAnchor : null;
  } else {
    state.rangeAnchorId = primary;
  }
  if (opts?.openDetail !== undefined) {
    state.detailOpen = opts.openDetail;
  }
}

/**
 * Toggle membership of `id` in the multi-selection while maintaining all selection
 * invariants (`selectedId` always in `selectedIds`, `detailOpen` closed if empty).
 */
export function toggleSelectionItem(
  state: SelectionState,
  id: string,
  opts?: { replaceExisting?: boolean }
): void {
  if (opts?.replaceExisting) {
    setSingleSelection(state, id);
    return;
  }
  const next = new Set(state.selectedIds);
  if (next.has(id)) {
    next.delete(id);
    if (next.size === 0) {
      clearSelectionState(state);
      return;
    }
    state.selectedIds = next;
    if (state.selectedId === id || !state.selectedId || !next.has(state.selectedId)) {
      const remaining = Array.from(next);
      state.selectedId = remaining[remaining.length - 1];
    }
    if (state.rangeAnchorId === id || (state.rangeAnchorId && !next.has(state.rangeAnchorId))) {
      state.rangeAnchorId = state.selectedId;
    }
  } else {
    next.add(id);
    state.selectedIds = next;
    state.selectedId = id;
    state.rangeAnchorId = id;
  }
}

/**
 * Select an inclusive contiguous range in `orderedIds` from `fromId` to `toId`,
 * focusing `toId` as `selectedId` while preserving `fromId` as `rangeAnchorId`.
 */
export function selectRangeInOrder(
  state: SelectionState,
  orderedIds: readonly string[],
  fromId: string,
  toId: string
): boolean {
  const i1 = orderedIds.indexOf(fromId);
  const i2 = orderedIds.indexOf(toId);
  if (i1 < 0 || i2 < 0) return false;
  const lo = Math.min(i1, i2);
  const hi = Math.max(i1, i2);
  const next = new Set<string>();
  for (let i = lo; i <= hi; i++) next.add(orderedIds[i]);
  state.selectedIds = next;
  state.selectedId = toId;
  state.rangeAnchorId = fromId;
  return true;
}

/**
 * Remove any selected IDs matching `shouldRemove` (e.g. deleted, hidden-private,
 * archived, or moved out of the tree) while repairing `selectedId`, `rangeAnchorId`,
 * and `detailOpen`.
 */
export function pruneSelection(
  state: SelectionState,
  shouldRemove: (id: string) => boolean
): boolean {
  const next = new Set<string>();
  let changed = false;
  for (const id of state.selectedIds) {
    if (shouldRemove(id)) changed = true;
    else next.add(id);
  }
  const primaryRemoved = Boolean(state.selectedId && shouldRemove(state.selectedId));
  const anchorRemoved = Boolean(state.rangeAnchorId && shouldRemove(state.rangeAnchorId));
  if (!changed && !primaryRemoved && !anchorRemoved) return false;

  if (next.size === 0) {
    clearSelectionState(state);
    return true;
  }

  state.selectedIds = next;
  if (!state.selectedId || !next.has(state.selectedId)) {
    state.selectedId = next.values().next().value ?? null;
  }
  if (state.rangeAnchorId && !next.has(state.rangeAnchorId)) {
    state.rangeAnchorId = state.selectedId;
  }
  return true;
}
