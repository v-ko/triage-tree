import { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import { Origin } from "sivkit/storage/domain-store/Origin";
import { WebSocketSyncedStore } from "sivkit/storage/sync/WebSocketSyncedStore";
import { Delta } from "sivkit/model/Delta";
import { action, registerRootActionChangesHandler } from "sivkit/registries/Action";
import { Projector, registerProjection } from "sivkit/registries/Projection";
import { getLogger } from "sivkit/logging";
import { ActiveChatState } from "./model/ActiveChatState";
import { Agent, T3Thread } from "./model/Agent";
import { Comment } from "./model/Comment";
import { Folder } from "./model/Folder";
import { KANBAN_ROOT_ID, KanbanCard, KanbanColumn } from "./model/Kanban";
import { Note } from "./model/Note";
import { ORG_STATS_ID, OrgActivityStats } from "./model/OrgActivityStats";
import type { UndoPushReceipt } from "./model/undoHistory";
import { Suggestion } from "./model/Suggestion";
import { TaskItem } from "./model/TaskItem";
import { BUFFER_ROOT_ID, TREE_ROOT_ID, TreeNode } from "./model/TreeNode";
import {
  IssueWorktreeBinding,
  ProjectWorkspace,
  QueuedAction,
  WorktreeSlot,
} from "./model/Worktree";

// Ensure all @entityType classes are retained and registered at startup
void [
  TreeNode,
  Folder,
  TaskItem,
  Note,
  Comment,
  OrgActivityStats,
  ActiveChatState,
  Agent,
  T3Thread,
  Suggestion,
  KanbanColumn,
  KanbanCard,
  ProjectWorkspace,
  WorktreeSlot,
  IssueWorktreeBinding,
  QueuedAction,
];

const log = getLogger("TriageStorage");

export type AnyTreeNode = Folder | TaskItem | Note;

export class TriageStore extends InMemoryStore {
  getNode(id: string): AnyTreeNode | undefined {
    const found = this.findOne({ id });
    if (found instanceof Folder || found instanceof TaskItem || found instanceof Note) {
      return found;
    }
    return undefined;
  }

  getFolder(id: string): Folder | undefined {
    const found = this.findOne({ id });
    return found instanceof Folder ? found : undefined;
  }

  getItem(id: string): TaskItem | undefined {
    const found = this.findOne({ id });
    return found instanceof TaskItem ? found : undefined;
  }

  getNote(id: string): Note | undefined {
    const found = this.findOne({ id });
    return found instanceof Note ? found : undefined;
  }

  getComment(id: string): Comment | undefined {
    const found = this.findOne({ id });
    return found instanceof Comment ? found : undefined;
  }

  commentsOf(parentId: string): Comment[] {
    const raw = Array.from(this.find({ parentId })).filter(
      (e): e is Comment => e instanceof Comment
    );
    return raw.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
    );
  }

  getAgent(id: string): Agent | undefined {
    const found = this.findOne({ id });
    return found instanceof Agent ? found : undefined;
  }

  getT3Thread(id: string): T3Thread | undefined {
    const found = this.findOne({ id });
    return found instanceof T3Thread ? found : undefined;
  }

  getSuggestion(id: string): Suggestion | undefined {
    const found = this.findOne({ id });
    return found instanceof Suggestion ? found : undefined;
  }

  getOrgActivityStats(): OrgActivityStats | undefined {
    const found = this.findOne({ id: ORG_STATS_ID });
    return found instanceof OrgActivityStats ? found : undefined;
  }

  /** All TreeNode children (`Folder | TaskItem | Note`) under `parentId`, sorted by rank. */
  treeChildrenOf(parentId: string): AnyTreeNode[] {
    const raw = Array.from(this.find({ parentId })).filter(
      (e): e is AnyTreeNode =>
        e instanceof Folder || e instanceof TaskItem || e instanceof Note
    );
    return TreeNode.sortByRank(raw);
  }

  /** Non-Note tree children (`Folder | TaskItem`), useful during staged rollout. */
  childrenOf(parentId: string): Array<Folder | TaskItem> {
    const raw = Array.from(this.find({ parentId })).filter(
      (e): e is Folder | TaskItem => e instanceof Folder || e instanceof TaskItem
    );
    return TreeNode.sortByRank(raw);
  }

  notesOf(parentId: string): Note[] {
    const raw = Array.from(this.find({ parentId })).filter(
      (e): e is Note => e instanceof Note
    );
    return TreeNode.sortByRank(raw);
  }

  agentsOf(parentId: string): Agent[] {
    const raw = Array.from(this.find({ parentId })).filter(
      (e): e is Agent => e instanceof Agent
    );
    return TreeNode.sortByRank(raw);
  }

  getKanbanColumn(id: string): KanbanColumn | undefined {
    const found = this.findOne({ id });
    return found instanceof KanbanColumn ? found : undefined;
  }

  getKanbanCard(id: string): KanbanCard | undefined {
    const found = this.findOne({ id });
    return found instanceof KanbanCard ? found : undefined;
  }

  kanbanColumns(): KanbanColumn[] {
    const raw = Array.from(this.find({ parentId: KANBAN_ROOT_ID })).filter(
      (e): e is KanbanColumn => e instanceof KanbanColumn
    );
    return TreeNode.sortByRank(raw);
  }

  kanbanCardsOf(columnId: string): KanbanCard[] {
    const raw = Array.from(this.find({ parentId: columnId })).filter(
      (e): e is KanbanCard => e instanceof KanbanCard
    );
    return TreeNode.sortByRank(raw);
  }

  worktreeSlotsOf(projectId: string): WorktreeSlot[] {
    const raw = Array.from(this.find({ parentId: projectId })).filter(
      (e): e is WorktreeSlot => e instanceof WorktreeSlot
    );
    return raw.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.rank - b.rank || a.id.localeCompare(b.id);
    });
  }

  queuedActionsOf(slotId: string): QueuedAction[] {
    const raw = Array.from(this.find({ parentId: slotId })).filter(
      (e): e is QueuedAction => e instanceof QueuedAction
    );
    return raw.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  }

  isEffectivelyArchived(nodeId: string): boolean {
    let cur = this.getNode(nodeId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.archivedAt) return true;
      cur = this.getNode(cur.parentId);
    }
    return false;
  }

  /** Walk up from `startId` to find the nearest surviving non-archived Folder. */
  findEnclosingFolderId(
    startId: string | null | undefined,
    excludeIds?: ReadonlySet<string>
  ): string | null {
    let curId = startId || "";
    const seen = new Set<string>();
    while (curId && curId !== TREE_ROOT_ID && curId !== BUFFER_ROOT_ID && !seen.has(curId)) {
      seen.add(curId);
      const node = this.getNode(curId);
      if (!node) break;
      if (
        node instanceof Folder &&
        (!excludeIds || !excludeIds.has(node.id)) &&
        !this.isEffectivelyArchived(node.id)
      ) {
        return node.id;
      }
      curId = node.parentId;
    }
    return null;
  }

  isDescendant(ancestorId: string, candidateId: string): boolean {
    let cur = this.getNode(candidateId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.parentId === ancestorId) return true;
      cur = this.getNode(cur.parentId);
    }
    return false;
  }

  wouldCreateDepCycle(itemId: string, depId: string): boolean {
    if (itemId === depId) return true;
    const visited = new Set<string>();
    const stack = [depId];
    while (stack.length > 0) {
      const curId = stack.pop()!;
      if (curId === itemId) return true;
      if (visited.has(curId)) continue;
      visited.add(curId);
      const cur = this.getNode(curId);
      if (!(cur instanceof TaskItem || cur instanceof Folder)) continue;
      for (const nextId of cur.dependsOn) {
        stack.push(nextId);
      }
    }
    return false;
  }

  isBlocked(itemId: string): boolean {
    const node = this.getNode(itemId);
    if (!(node instanceof TaskItem || node instanceof Folder)) return false;
    for (const depId of node.dependsOn) {
      const dep = this.getNode(depId);
      if (dep instanceof TaskItem && dep.status !== "done") return true;
      if (dep instanceof Folder && !dep.done) return true;
    }
    return false;
  }

  /**
   * Delete a TreeNode and all descendant TreeNodes (`Folder | TaskItem | Note`),
   * rescuing any contained Agents to the nearest surviving enclosing Folder lobby
   * (or Buffer) and pruning `depends_on` references on surviving TaskItems & Folders.
   */
  removeSubtree(id: string): void {
    const root = this.getNode(id);
    if (!root) return;

    const toRemove: AnyTreeNode[] = [];
    const removedIds = new Set<string>();
    const collect = (node: AnyTreeNode) => {
      if (removedIds.has(node.id)) return;
      removedIds.add(node.id);
      for (const child of this.treeChildrenOf(node.id)) {
        collect(child);
      }
      toRemove.push(node);
    };
    collect(root);

    // Rescue every Agent parked/assigned inside the deleted subtree
    const rescueParent =
      this.findEnclosingFolderId(root.parentId, removedIds) ?? BUFFER_ROOT_ID;
    const existingRescueAgents = this.agentsOf(rescueParent);
    let rescueRank = existingRescueAgents.length > 0 ? existingRescueAgents[0].rank / 2 : 1;

    for (const node of toRemove) {
      for (const agent of this.agentsOf(node.id)) {
        agent.replace({
          parent_id: rescueParent,
          pending_dispatch: false,
          rank: rescueRank,
        });
        this.updateOne(agent);
        rescueRank = rescueRank / 2;
      }
    }

    for (const node of toRemove) {
      for (const comment of this.commentsOf(node.id)) {
        this.removeOne(comment);
      }
      this.removeOne(node);
    }

    // Clean up any depends_on references pointing to removed nodes
    for (const entity of Array.from(this.find({}))) {
      if (!(entity instanceof TaskItem || entity instanceof Folder)) continue;
      const deps = entity.dependsOn;
      if (!deps.some((d) => removedIds.has(d))) continue;
      const nextDeps = deps.filter((d) => !removedIds.has(d));
      entity.replace({ depends_on: nextDeps });
      this.updateOne(entity);
    }
  }
}

export class TriageStorage {
  store = new TriageStore();
  readonly undoOrigin = new Origin("undo");
  private _syncService: WebSocketSyncedStore;
  private readonly _revertOrigin = new Origin("revert");
  private _onUserDelta: ((actionName: string, delta: Delta) => UndoPushReceipt | null) | null = null;
  private _onPushFailed: ((receipt: UndoPushReceipt) => void) | null = null;
  private _onOrgUserDelta: ((actionName: string, delta: Delta) => void) | null = null;
  private _pendingUndoReceipt: UndoPushReceipt | null = null;

  constructor(
    wsUrl: string,
    project: Projector<TriageStore>,
    onConnectionStateChanged?: (connected: boolean) => void
  ) {
    this._syncService = new WebSocketSyncedStore({
      role: "receiver",
      url: wsUrl,
      onConnectionStateChanged,
    });
    this._syncService.setStore(this.store);
    registerProjection(this.store, project);
    registerRootActionChangesHandler(this.store, (rootAction, changes) => {
      const local = new Delta({});
      const undoable = new Delta({});
      for (const change of changes) {
        if (change.origin !== this._syncService.origin && change.origin !== this._revertOrigin) {
          local.mergeWithPriority(change.delta.copy());
          if (change.origin !== this.undoOrigin && rootAction.issuer === "user") {
            undoable.mergeWithPriority(change.delta.copy());
          }
        }
      }
      const explicitReceipt = this._pendingUndoReceipt;
      this._pendingUndoReceipt = null;
      const undoReceipt = explicitReceipt ?? (this._onUserDelta?.(rootAction.name, undoable) ?? null);
      if (!local.isEmpty()) {
        this._push(local, undoReceipt, !undoable.isEmpty() ? { actionName: rootAction.name, undoable } : null);
      }
    });
  }

  setPendingUndoReceipt(receipt: UndoPushReceipt | null): void {
    this._pendingUndoReceipt = receipt;
  }

  setUndoHooks(hooks: {
    onUserDelta: (actionName: string, delta: Delta) => UndoPushReceipt | null;
    onPushFailed: (receipt: UndoPushReceipt) => void;
    onOrgUserDelta?: (actionName: string, delta: Delta) => void;
  }): void {
    this._onUserDelta = hooks.onUserDelta;
    this._onPushFailed = hooks.onPushFailed;
    this._onOrgUserDelta = hooks.onOrgUserDelta ?? null;
  }

  initialize(): Promise<void> {
    return this._syncService.initialize();
  }

  @action({ issuer: "service" })
  receiveServerDelta(delta: Delta): void {
    this.store.applyDelta(delta, this._syncService.origin, true);
  }

  private _push(
    delta: Delta,
    undoReceipt: UndoPushReceipt | null = null,
    orgPayload: { actionName: string; undoable: Delta } | null = null
  ): void {
    this._syncService
      .pushDelta(delta)
      .then(() => {
        if (orgPayload) {
          this._onOrgUserDelta?.(orgPayload.actionName, orgPayload.undoable);
        }
      })
      .catch((err: unknown) => {
        const eff: Delta =
          err &&
          typeof err === "object" &&
          "effectiveDelta" in err &&
          (err as { effectiveDelta?: unknown }).effectiveDelta instanceof Delta
            ? (err as { effectiveDelta: Delta }).effectiveDelta
            : delta;
        if (eff.isEmpty()) {
          // Superseded by a server full_state snapshot; local store already matches authority.
          log.warning("Push superseded by server snapshot, skipping local revert", err);
          return;
        }
        log.error("Pushing changes failed, reverting", err);
        this._revert(eff);
        if (undoReceipt && undoReceipt.kind !== "noop") {
          this._onPushFailed?.(undoReceipt);
        }
      });
  }

  @action({ issuer: "service" })
  private _revert(delta: Delta): void {
    this.store.applyDelta(delta.reversed(), this._revertOrigin, true);
  }
}
