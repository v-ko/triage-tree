export const KANBAN_COL_MAX_WIDTH = 600;
export const KANBAN_COL_MIN_WIDTH = 240;
export const KANBAN_SLIP_WIDTH = 36;
export const KANBAN_COL_GAP = 10;
export const KANBAN_PADDING_X = 24;
export const KANBAN_ADD_COL_RESERVE = 96;

/**
 * Compute which non-manually-collapsed Kanban columns should auto-collapse
 * into vertical slips so the remaining expanded columns stay >= minWidth
 * without overflowing horizontally. Collapses trailing (rightmost) columns first
 * while keeping recently expanded columns open.
 */
export function computeAutoCollapsedKanbanColumns(
  columnIds: readonly string[],
  manuallyCollapsedIds: ReadonlySet<string>,
  containerWidth: number,
  recentExpandedIds: readonly string[] = []
): Set<string> {
  const autoCollapsed = new Set<string>();
  if (containerWidth <= 0 || columnIds.length <= 1) return autoCollapsed;

  const candidates = columnIds.filter((id) => !manuallyCollapsedIds.has(id));
  if (candidates.length <= 1) return autoCollapsed;

  const totalSlots = columnIds.length;
  const usableWidth =
    containerWidth - KANBAN_PADDING_X - KANBAN_ADD_COL_RESERVE - totalSlots * KANBAN_COL_GAP;

  // Solve: (usableWidth - (totalSlots - E) * SLIP_W) / E >= MIN_W
  const maxExpanded = Math.max(
    1,
    Math.floor(
      (usableWidth - totalSlots * KANBAN_SLIP_WIDTH) / (KANBAN_COL_MIN_WIDTH - KANBAN_SLIP_WIDTH)
    )
  );

  const toCollapseCount = candidates.length - maxExpanded;
  if (toCollapseCount <= 0) return autoCollapsed;

  const priorityIndex = new Map<string, number>();
  recentExpandedIds.forEach((id, idx) => {
    if (!priorityIndex.has(id)) priorityIndex.set(id, idx);
  });

  const nonPrioritized = candidates.filter((id) => !priorityIndex.has(id)).reverse();
  const prioritizedOldestFirst = candidates
    .filter((id) => priorityIndex.has(id))
    .sort((a, b) => (priorityIndex.get(b) ?? 0) - (priorityIndex.get(a) ?? 0));

  const collapseOrder = [...nonPrioritized, ...prioritizedOldestFirst];
  for (let i = 0; i < toCollapseCount && i < collapseOrder.length; i++) {
    autoCollapsed.add(collapseOrder[i]);
  }
  return autoCollapsed;
}
