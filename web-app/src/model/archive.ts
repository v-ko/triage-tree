/**
 * Pure traversal helpers for Archive Settled candidate discovery and Archive section rows.
 *
 * Both active tree items (`treeRootId`) and parked Buffer items (`bufferRootId`) are walked
 * so settled issues/folders in the Buffer are included in the Archive Settled celebration
 * modal and archived items nested under Buffer folders remain visible in the Archive section.
 */

export interface ArchivableNodeInput {
  id: string;
  title: string;
  nodeKind: "issue" | "folder" | "note";
  isDone: boolean;
  isRejected: boolean;
  isArchivedSelf: boolean;
  isPrivateSelf: boolean;
  isPeriodicSelf: boolean;
  archivedAt: string | null;
  createdAt: string;
}

type SettledTargetNode<T extends ArchivableNodeInput> = [
  Extract<T, { nodeKind: "issue" | "folder" }>,
] extends [never]
  ? T
  : Extract<T, { nodeKind: "issue" | "folder" }>;

export interface ArchivableSettledEntry<T extends ArchivableNodeInput> {
  item: SettledTargetNode<T>;
  chain: string[];
  nestedCount: number;
}

export interface ArchivedRowEntry<T extends ArchivableNodeInput> {
  item: T;
  depth: number;
  chain: string[];
  isRootArchived: boolean;
}

export interface ArchiveWalkOptions {
  hidePrivate: boolean;
  treeRootId: string;
  bufferRootId: string;
}

/**
 * Collect active (non-archived) done/rejected TaskItems and done Folders across both
 * the active tree and Buffer, skipping periodic hosts and closed parents that still
 * contain open descendants.
 */
export function collectArchivableSettledItems<T extends ArchivableNodeInput>(
  childrenByParentId: ReadonlyMap<string, readonly T[]>,
  opts: ArchiveWalkOptions
): ArchivableSettledEntry<T>[] {
  const results: ArchivableSettledEntry<T>[] = [];
  const visited = new Set<string>();

  const inspectSubtree = (
    nodeId: string,
    ancPrivate: boolean
  ): { hasOpen: boolean; count: number } => {
    let hasOpen = false;
    let count = 0;
    const kids = childrenByParentId.get(nodeId) || [];
    for (const kid of kids) {
      if (kid.isArchivedSelf) continue;
      const effPrivate = ancPrivate || kid.isPrivateSelf;
      if (opts.hidePrivate && effPrivate) continue;
      count += 1;
      if ((!kid.isDone && !kid.isRejected) || kid.isPeriodicSelf) {
        hasOpen = true;
      }
      const sub = inspectSubtree(kid.id, effPrivate);
      if (sub.hasOpen) hasOpen = true;
      count += sub.count;
    }
    return { hasOpen, count };
  };

  const walk = (parentId: string, chain: string[], ancPrivate: boolean) => {
    for (const node of childrenByParentId.get(parentId) || []) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      if (node.isArchivedSelf) continue;
      const effPrivate = ancPrivate || node.isPrivateSelf;
      if (opts.hidePrivate && effPrivate) continue;

      if (node.isPeriodicSelf) continue;

      if (
        (node.nodeKind === "issue" && (node.isDone || node.isRejected)) ||
        (node.nodeKind === "folder" && node.isDone)
      ) {
        const sub = inspectSubtree(node.id, effPrivate);
        if (!sub.hasOpen) {
          results.push({
            item: node as SettledTargetNode<T>,
            chain,
            nestedCount: sub.count,
          });
          continue;
        }
      }
      walk(node.id, [...chain, node.title], effPrivate);
    }
  };

  walk(opts.treeRootId, [], false);
  walk(opts.bufferRootId, ["Buffer"], false);
  return results;
}

/**
 * Collect archived root nodes and their descendants across both the active tree and Buffer,
 * ordered newest-archived first.
 */
export function collectArchivedTreeRows<T extends ArchivableNodeInput>(
  childrenByParentId: ReadonlyMap<string, readonly T[]>,
  opts: ArchiveWalkOptions
): ArchivedRowEntry<T>[] {
  const roots: Array<{ item: T; chain: string[]; effPrivate: boolean }> = [];
  const visited = new Set<string>();

  const findRoots = (parentId: string, chain: string[], ancPrivate: boolean) => {
    for (const node of childrenByParentId.get(parentId) || []) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      const effPrivate = ancPrivate || node.isPrivateSelf;
      if (opts.hidePrivate && effPrivate) continue;
      if (node.isArchivedSelf) {
        roots.push({ item: node, chain, effPrivate });
        continue;
      }
      findRoots(node.id, [...chain, node.title], effPrivate);
    }
  };

  findRoots(opts.treeRootId, [], false);
  findRoots(opts.bufferRootId, ["Buffer"], false);

  roots.sort((a, b) => {
    const timeCmp = (b.item.archivedAt || "").localeCompare(a.item.archivedAt || "");
    if (timeCmp !== 0) return timeCmp;
    return (b.item.createdAt || "").localeCompare(a.item.createdAt || "");
  });

  const rows: ArchivedRowEntry<T>[] = [];
  const emitSubtree = (
    node: T,
    depth: number,
    chain: string[],
    ancPrivate: boolean
  ) => {
    rows.push({
      item: node,
      depth,
      chain,
      isRootArchived: depth === 0,
    });
    for (const kid of childrenByParentId.get(node.id) || []) {
      if (visited.has(kid.id)) continue;
      visited.add(kid.id);
      const effPrivate = ancPrivate || kid.isPrivateSelf;
      if (opts.hidePrivate && effPrivate) continue;
      emitSubtree(kid, depth + 1, [...chain, node.title], effPrivate);
    }
  };

  for (const r of roots) {
    emitSubtree(r.item, 0, r.chain, r.effPrivate);
  }
  return rows;
}
