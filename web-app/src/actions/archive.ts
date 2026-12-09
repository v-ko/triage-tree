import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { AnyTreeNode } from "../TriageStorage";
import { T3Thread } from "../model/Agent";
import { OrgActivityStats } from "../model/OrgActivityStats";
import { pruneSelection } from "../model/selection";
import { BUFFER_ROOT_ID, TaskItem } from "../model/TaskItem";
import { advanceReviewAfterMutation, captureReviewSnapshot } from "./review";

class ArchiveActions {
  @action
  setArchivedState(state: AppViewState, id: string, archived: boolean): void {
    if (archived) {
      this.archiveItems(state, [id]);
      return;
    }
    const node = triage.storage.store.getNode(id);
    if (!node) return;
    node.replace({ archived_at: null });
    triage.storage.store.updateOne(node);
  }

  /**
   * Archive one or more TreeNodes (and/or explicitly selected settled Agents) atomically:
   * - Records `last_assignee_name` on swept TaskItems.
   * - Removes agents listed in `opts.archiveAgentIds` (and already-archived agents not in
   *   `opts.keepAgentIds`) from TriageTree.
   * - Rescues all remaining agents on swept nodes — including settled agents left unchecked —
   *   to the nearest surviving non-archived enclosing Folder lobby (or Buffer).
   */
  @action
  archiveItems(
    state: AppViewState,
    ids: readonly string[],
    opts?: {
      archiveAgentIds?: readonly string[];
      keepAgentIds?: readonly string[];
    }
  ): number {
    const store = triage.storage.store;
    const nowIso = new Date().toISOString();
    const idSet = new Set(ids);
    const archiveAgentIdSet = new Set(opts?.archiveAgentIds ?? []);
    const keepAgentIdSet = new Set(opts?.keepAgentIds ?? []);
    const newlyArchivedRootIds = new Set<string>();
    const rootNodes: AnyTreeNode[] = [];

    for (const id of idSet) {
      const node = store.getNode(id);
      if (!node || node.archivedAt) continue;
      newlyArchivedRootIds.add(node.id);
      rootNodes.push(node);
    }
    if (rootNodes.length === 0 && archiveAgentIdSet.size === 0) return 0;

    const sweptNodes: AnyTreeNode[] = [];
    const sweptIds = new Set<string>();
    const collectSubtree = (node: AnyTreeNode) => {
      if (sweptIds.has(node.id)) return;
      sweptIds.add(node.id);
      sweptNodes.push(node);
      for (const kid of store.treeChildrenOf(node.id)) {
        if (!kid.archivedAt) collectSubtree(kid);
      }
    };
    for (const root of rootNodes) {
      collectSubtree(root);
    }

    const changes: Change[] = [];
    const rescueRankByParent = new Map<string, number>();
    const nextRescueRank = (parentId: string): number => {
      const prev = rescueRankByParent.get(parentId);
      if (prev !== undefined) {
        const next = prev / 2;
        rescueRankByParent.set(parentId, next);
        return next;
      }
      const existing = store.agentsOf(parentId);
      const first = existing.length > 0 ? existing[0].rank / 2 : 1;
      rescueRankByParent.set(parentId, first);
      return first;
    };

    const handledAgentIds = new Set<string>();
    const removedAgentIds = new Set<string>();

    for (const swept of sweptNodes) {
      const agentsHere = store.agentsOf(swept.id);
      let recordedName: string | null = null;
      if (agentsHere.length > 0) {
        recordedName = agentsHere[0].name || null;
      } else if (swept instanceof TaskItem && swept.humanAssignee) {
        recordedName = state.selfName || "Me";
      }

      const isRoot = newlyArchivedRootIds.has(swept.id);
      if (isRoot || (swept instanceof TaskItem && recordedName && !swept.lastAssigneeName)) {
        const updated = swept.copy();
        if (swept instanceof TaskItem) {
          updated.replace({
            ...(isRoot ? { archived_at: nowIso } : {}),
            ...(recordedName ? { last_assignee_name: recordedName } : {}),
          });
        } else if (isRoot) {
          updated.replace({ archived_at: nowIso });
        }
        changes.push(swept.changeFrom(updated));
      }

      const rescueParent =
        store.findEnclosingFolderId(swept.parentId, sweptIds) ?? BUFFER_ROOT_ID;
      for (const ag of agentsHere) {
        if (handledAgentIds.has(ag.id)) continue;
        handledAgentIds.add(ag.id);
        const shouldRemove =
          archiveAgentIdSet.has(ag.id) ||
          (ag instanceof T3Thread && ag.archived && !keepAgentIdSet.has(ag.id));
        if (shouldRemove) {
          changes.push(Change.delete(ag));
          removedAgentIds.add(ag.id);
          continue;
        }
        const updatedAg = ag.copy();
        updatedAg.replace({
          parent_id: rescueParent,
          pending_dispatch: false,
          rank: nextRescueRank(rescueParent),
        });
        changes.push(ag.changeFrom(updatedAg));
      }
    }

    for (const aid of archiveAgentIdSet) {
      if (handledAgentIds.has(aid)) continue;
      const ag = store.getAgent(aid);
      if (!ag) continue;
      handledAgentIds.add(aid);
      changes.push(Change.delete(ag));
      removedAgentIds.add(ag.id);
    }

    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }

    if (state.activeChatThreadId && removedAgentIds.has(state.activeChatThreadId)) {
      state.activeChatThreadId = null;
    }

    const isArchivedNow = (nodeId: string): boolean => store.isEffectivelyArchived(nodeId);

    pruneSelection(state, isArchivedNow);
    if (state.editingId && isArchivedNow(state.editingId)) {
      state.editingId = null;
    }
    if (state.linkingDep && isArchivedNow(state.linkingDep.itemId)) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
    if (reviewSnap && reviewSnap.prevReviewId && isArchivedNow(reviewSnap.prevReviewId)) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
    return newlyArchivedRootIds.size + removedAgentIds.size;
  }

  @action({ issuer: "service" })
  resetOrgActivityStats(): void {
    const store = triage.storage.store;
    const nowIso = new Date().toISOString();
    const existing = store.getOrgActivityStats();
    if (existing) {
      existing.replace({ counts: {}, last_settled_at: nowIso });
      store.updateOne(existing);
    } else {
      store.insertOne(OrgActivityStats.create({ counts: {}, last_settled_at: nowIso }));
    }
  }

  /**
   * Archive selected settled items and settled T3 agents together, and reset
   * organization/review action stats for the completed cycle.
   * Dispatches `thread.archive` in T3 for each selected agent before removing it from TriageTree;
   * any agent whose T3 archive fails is preserved (and drops to lobby if its issue was archived).
   */
  async archiveSettled(
    state: AppViewState,
    itemIds: readonly string[],
    agentIds: readonly string[],
    keepAgentIds: readonly string[] = []
  ): Promise<{
    archivedItems: number;
    archivedAgents: number;
    failedAgents: Array<{ id: string; name: string; error: string }>;
  }> {
    const store = triage.storage.store;
    const succeededAgentIds: string[] = [];
    const failedAgents: Array<{ id: string; name: string; error: string }> = [];

    const uniqueAgentIds = Array.from(new Set(agentIds));
    const results = await Promise.allSettled(
      uniqueAgentIds.map(async (aid) => {
        const ag = store.getAgent(aid);
        if (!ag) return { id: aid, skipped: true };
        if (ag instanceof T3Thread && !ag.archived) {
          await triage.t3.updateThreadState(ag.id, "archive");
        }
        return { id: aid, skipped: false };
      })
    );

    results.forEach((res, idx) => {
      const aid = uniqueAgentIds[idx];
      if (res.status === "fulfilled") {
        if (!res.value.skipped) succeededAgentIds.push(aid);
      } else {
        const ag = store.getAgent(aid);
        const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
        failedAgents.push({ id: aid, name: ag?.name || aid, error: msg });
      }
    });

    const keepAll = [...keepAgentIds, ...failedAgents.map((f) => f.id)];
    const archivedItemsCount = itemIds.filter((id) => {
      const node = store.getNode(id);
      return Boolean(node && !node.archivedAt);
    }).length;
    const hadArchiveTargets = itemIds.length > 0 || uniqueAgentIds.length > 0;
    if (archivedItemsCount > 0 || succeededAgentIds.length > 0) {
      this.archiveItems(state, itemIds, {
        archiveAgentIds: succeededAgentIds,
        keepAgentIds: keepAll,
      });
    }
    if (!hadArchiveTargets || archivedItemsCount > 0 || succeededAgentIds.length > 0) {
      this.resetOrgActivityStats();
    }

    return {
      archivedItems: archivedItemsCount,
      archivedAgents: succeededAgentIds.length,
      failedAgents,
    };
  }
}

export const archiveActions = new ArchiveActions();
