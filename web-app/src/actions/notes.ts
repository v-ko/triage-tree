import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { ensureTaskItemInStore } from "./treeHelpers";
import { T3Thread, UNPLACED_AGENTS_ROOT_ID } from "../model/Agent";
import { normalizeResourceUri, Note, parseFileUri } from "../model/Note";
import { Folder } from "../model/Folder";
import { setSingleSelection } from "../model/selection";
import {
  BUFFER_ROOT_ID,
  SELF_ASSIGNEE_URI,
  TaskItem,
  TREE_ROOT_ID,
} from "../model/TaskItem";
import { TreeNode } from "../model/TreeNode";

export type T3TargetState =
  | "regular"
  | "done"
  | "frozen"
  | "settled"
  | "archive"
  | "unarchive"
  | "cancel";

export type AgentDispatchKind =
  | "implement"
  | "review"
  | "qa"
  | "assess"
  | "plan"
  | "continue"
  | "next-step";

export function defaultDispatchKindForItem(opts: {
  isDone: boolean;
  isReviewNeeded: boolean;
  isQaNeeded?: boolean;
  isReady: boolean;
  isInProgressExplicit: boolean;
  isFrozen: boolean;
  isRejected: boolean;
}): AgentDispatchKind | null {
  if (opts.isDone) return null;
  if (opts.isReviewNeeded) return "review";
  if (opts.isQaNeeded) return "qa";
  if (opts.isReady) return "implement";
  if (opts.isInProgressExplicit) return "continue";
  if (opts.isFrozen || opts.isRejected) return "plan";
  return "assess";
}

class NoteActions {
  private _bannerTimer: number | null = null;

  @action
  setStatusBanner(
    state: AppViewState,
    banner: { kind: "info" | "error"; message: string } | null,
    autoClearMs: number = 0
  ): void {
    if (this._bannerTimer !== null) {
      window.clearTimeout(this._bannerTimer);
      this._bannerTimer = null;
    }
    state.statusBanner = banner;
    if (banner && autoClearMs > 0) {
      this._bannerTimer = window.setTimeout(() => {
        this._bannerTimer = null;
        this.setStatusBanner(state, null);
      }, autoClearMs);
    }
  }

  @action
  setActiveChatThread(state: AppViewState, threadId: string | null): void {
    state.activeChatThreadId = threadId || null;
  }

  @action
  addNote(
    state: AppViewState,
    parentId: string,
    url: string,
    text: string = "",
    notes: string = ""
  ): Note {
    const targetParent = parentId || TREE_ROOT_ID;
    const siblings = triage.storage.store.treeChildrenOf(targetParent);
    const rank = TreeNode.getNewRankAt(siblings, siblings.length);
    const normUrl = url.trim() ? normalizeResourceUri(url, state.t3EnvironmentId) : "";
    const isLocalFile = Boolean(normUrl && parseFileUri(normUrl));
    const meta: Record<string, unknown> = {};
    if (notes.trim()) meta.notes = notes.trim();
    const note = Note.create({
      parentId: targetParent,
      rank,
      text: isLocalFile ? "" : text.trim(),
      url: normUrl,
      metadata: meta,
    });
    triage.storage.store.insertOne(note);
    if (targetParent !== TREE_ROOT_ID) {
      state.collapsedIds.delete(targetParent);
    }
    return note;
  }

  @action
  reparentNote(state: AppViewState, noteId: string, newParentId: string): void {
    const note = triage.storage.store.getNote(noteId);
    if (!note || note.parentId === newParentId) return;
    const siblings = triage.storage.store.treeChildrenOf(newParentId);
    const rank = TreeNode.getNewRankAt(siblings, siblings.length);
    note.replace({ parent_id: newParentId, rank, modified_at: new Date().toISOString() });
    triage.storage.store.updateOne(note);
    if (newParentId !== TREE_ROOT_ID) {
      state.collapsedIds.delete(newParentId);
    }
  }

  /**
   * Move a plain-text buffer Note into the Tree (keeping it as a Note with the same ID!).
   */
  @action
  moveBufferNoteToTree(
    state: AppViewState,
    noteId: string,
    targetId: string | null,
    position: "before" | "after" | "into"
  ): Note | null {
    const store = triage.storage.store;
    const note = store.getNote(noteId);
    if (!note) return null;

    let parentId = TREE_ROOT_ID;
    let insertIdx: number | null = null;
    if (targetId) {
      const target = store.getNode(targetId);
      if (target) {
        if (position === "into") {
          parentId = target.id;
        } else {
          parentId = target.parentId;
          const sibs = store
            .treeChildrenOf(parentId)
            .filter((s) => s.id !== note.id && !(s instanceof Note && s.url));
          const idx = sibs.findIndex((s) => s.id === target.id);
          if (idx >= 0) insertIdx = position === "before" ? idx : idx + 1;
        }
      }
    }

    const siblings = store
      .treeChildrenOf(parentId)
      .filter((s) => s.id !== note.id && !(s instanceof Note && s.url));
    const rank = TreeNode.getNewRankAt(
      siblings,
      insertIdx !== null ? insertIdx : siblings.length
    );

    note.replace({ parent_id: parentId, rank, modified_at: new Date().toISOString() });
    store.updateOne(note);

    if (parentId !== TREE_ROOT_ID) {
      state.collapsedIds.delete(parentId);
    }
    setSingleSelection(state, note.id);
    return note;
  }

  @action
  reorderBufferNote(
    _state: AppViewState,
    noteId: string,
    targetNoteId: string,
    position: "before" | "after"
  ): void {
    const store = triage.storage.store;
    const note = store.getNote(noteId);
    if (!note || noteId === targetNoteId) return;
    const sibs = store.notesOf(BUFFER_ROOT_ID).filter((n) => n.id !== noteId);
    const idx = sibs.findIndex((n) => n.id === targetNoteId);
    if (idx < 0) return;
    const insertIdx = position === "before" ? idx : idx + 1;
    const rank = TreeNode.getNewRankAt(sibs, insertIdx);
    note.replace({ parent_id: BUFFER_ROOT_ID, rank, modified_at: new Date().toISOString() });
    store.updateOne(note);
  }

  @action
  updateNoteText(_state: AppViewState, noteId: string, text: string): void {
    const note = triage.storage.store.getNote(noteId);
    if (!note) return;
    const trimmed = text.trim();
    if (!trimmed && !note.url) return;
    const nextContent = { ...note.content };
    if (trimmed) nextContent.text = trimmed;
    else delete nextContent.text;
    note.replace({ content: nextContent, modified_at: new Date().toISOString() });
    triage.storage.store.updateOne(note);
  }

  @action
  deleteNote(_state: AppViewState, noteId: string): void {
    const note = triage.storage.store.getNote(noteId);
    if (!note) return;
    triage.storage.store.removeOne(note);
  }

  // --- Unified Agent placement (Buffer <-> Project lobby <-> Issue <-> Unplaced) ---

  /**
   * Move any `Agent` (`T3Thread`) to:
   * - `UNPLACED_AGENTS_ROOT_ID`: remove from Buffer/lobby/issue (keeps T3 thread)
   * - `BUFFER_ROOT_ID`: park in Buffer
   * - `<Project.id>`: park in Project lobby (0..N agents)
   * - `<TaskItem.id>` (or `<Note.id>`, auto-promoted to `TaskItem`): assign to Issue (0..1 agent,
   *   displacing any previous agent to enclosing Project lobby or Buffer and clearing human_assignee)
   */
  @action
  moveAgent(
    state: AppViewState,
    agentId: string,
    targetParentId: string,
    opts?: { notify?: boolean; prepend?: boolean }
  ): boolean {
    const store = triage.storage.store;
    const agent = store.getAgent(agentId);
    if (!agent) return false;

    const isRootBucket =
      targetParentId === UNPLACED_AGENTS_ROOT_ID || targetParentId === BUFFER_ROOT_ID;

    let targetNode = isRootBucket ? undefined : store.getNode(targetParentId);
    if (!isRootBucket && !targetNode) return false;

    // Auto-promote a tree Note to TaskItem (same ID!) when an Agent is dropped onto it
    if (targetNode instanceof Note) {
      targetNode = ensureTaskItemInStore(store, targetNode.id);
      if (!targetNode) return false;
    }

    if (agent.parentId === targetParentId) {
      return false;
    }

    const changes: Change[] = [];
    const isTaskTarget = targetNode instanceof TaskItem;

    // Single-agent rule for TaskItem targets
    if (isTaskTarget && targetNode instanceof TaskItem) {
      if (targetNode.humanAssignee) {
        const updatedTask = targetNode.copy();
        updatedTask.replace({ human_assignee: null });
        changes.push(targetNode.changeFrom(updatedTask));
      }
      const displaceParent =
        store.findEnclosingFolderId(targetNode.parentId) ?? BUFFER_ROOT_ID;
      const existingDisplace = store.agentsOf(displaceParent);
      let nextDisplaceRank =
        existingDisplace.length > 0 ? existingDisplace[0].rank / 2 : 1;
      for (const other of store.agentsOf(targetNode.id)) {
        if (other.id === agent.id) continue;
        const updatedOther = other.copy();
        updatedOther.replace({
          parent_id: displaceParent,
          pending_dispatch: false,
          rank: nextDisplaceRank,
        });
        changes.push(other.changeFrom(updatedOther));
        nextDisplaceRank /= 2;
      }
    }

    const destSiblings = store
      .agentsOf(targetParentId)
      .filter((a) => a.id !== agent.id);
    const nextRank = isTaskTarget
      ? 1
      : TreeNode.getNewRankAt(destSiblings, opts?.prepend ? 0 : destSiblings.length);

    const shouldNotifyNow = Boolean(opts?.notify);
    const isLocalT3 =
      agent instanceof T3Thread &&
      (!agent.environmentId || !state.t3EnvironmentId || agent.environmentId === state.t3EnvironmentId);
    const nextPending = isTaskTarget && isLocalT3 && !shouldNotifyNow;

    const updatedAgent = agent.copy();
    updatedAgent.replace({
      parent_id: targetParentId,
      rank: nextRank,
      pending_dispatch: nextPending,
    });
    changes.push(agent.changeFrom(updatedAgent));

    store.applyDelta(Delta.fromChanges(changes));

    if (shouldNotifyNow && isTaskTarget && targetNode instanceof TaskItem && isLocalT3 && state.t3Connected) {
      const dispatchKind =
        defaultDispatchKindForItem({
          isDone: targetNode.status === "done",
          isReviewNeeded: targetNode.status === "review-needed",
          isQaNeeded: targetNode.status === "qa-needed",
          isReady: targetNode.status === "ready",
          isInProgressExplicit: targetNode.status === "in-progress",
          isFrozen: targetNode.frozen,
          isRejected: targetNode.status === "rejected",
        }) ?? "next-step";
      void triage.worktrees.dispatchIssue(targetNode.id, dispatchKind).catch((err) => {
        console.error("Failed to dispatch T3 assignment message:", err);
      });
    }
    return true;
  }

  /**
   * Unpark / dismiss an Agent one step outward:
   * - Issue -> enclosing Project lobby (or Buffer)
   * - Project lobby -> Buffer
   * - Buffer -> Unplaced pool
   */
  @action
  unparkAgent(state: AppViewState, agentId: string): void {
    const store = triage.storage.store;
    const agent = store.getAgent(agentId);
    if (!agent) return;
    if (agent.parentId === BUFFER_ROOT_ID) {
      this.moveAgent(state, agentId, UNPLACED_AGENTS_ROOT_ID);
      return;
    }
    const parent = store.getNode(agent.parentId);
    if (parent instanceof Folder) {
      this.moveAgent(state, agentId, BUFFER_ROOT_ID, { prepend: true });
      return;
    }
    if (parent instanceof TaskItem) {
      const dest = store.findEnclosingFolderId(parent.parentId) ?? BUFFER_ROOT_ID;
      this.moveAgent(state, agentId, dest, { prepend: true });
      return;
    }
    this.moveAgent(state, agentId, UNPLACED_AGENTS_ROOT_ID);
  }

  @action
  dismissAgentPending(_state: AppViewState, agentId: string): void {
    const store = triage.storage.store;
    const agent = store.getAgent(agentId);
    if (!agent || !agent.pendingDispatch) return;
    agent.replace({ pending_dispatch: false });
    store.updateOne(agent);
  }

  @action
  restoreAgentPending(_state: AppViewState, agentId: string): void {
    const store = triage.storage.store;
    const agent = store.getAgent(agentId);
    if (!agent || agent.pendingDispatch) return;
    agent.replace({ pending_dispatch: true });
    store.updateOne(agent);
  }

  @action
  unassignItem(
    _state: AppViewState,
    itemId: string,
    returnToBuffer: boolean = false
  ): void {
    const store = triage.storage.store;
    const item = store.getItem(itemId);
    if (!item) return;

    const changes: Change[] = [];
    if (item.humanAssignee) {
      const updated = item.copy();
      updated.replace({ human_assignee: null });
      changes.push(item.changeFrom(updated));
    }

    const agents = store.agentsOf(item.id);
    if (agents.length > 0) {
      const destParent = returnToBuffer
        ? BUFFER_ROOT_ID
        : store.findEnclosingFolderId(item.parentId) ?? BUFFER_ROOT_ID;
      const existing = store.agentsOf(destParent);
      let nextRank = existing.length > 0 ? existing[0].rank / 2 : 1;
      for (const ag of agents) {
        const updated = ag.copy();
        updated.replace({
          parent_id: destParent,
          pending_dispatch: false,
          rank: nextRank,
        });
        changes.push(ag.changeFrom(updated));
        nextRank /= 2;
      }
    }

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }
  }

  @action
  assignSelfToItem(
    _state: AppViewState,
    itemId: string,
    sourceItemId?: string
  ): boolean {
    const store = triage.storage.store;
    const target = ensureTaskItemInStore(store, itemId);
    if (!target) return false;

    const changes: Change[] = [];

    if (sourceItemId && sourceItemId !== target.id) {
      const src = store.getItem(sourceItemId);
      if (src && src.humanAssignee) {
        const updatedSrc = src.copy();
        updatedSrc.replace({ human_assignee: null });
        changes.push(src.changeFrom(updatedSrc));
      }
    }

    // Displace any Agent currently assigned to target -> enclosing Project lobby or Buffer
    const existingAgents = store.agentsOf(target.id);
    if (existingAgents.length > 0) {
      const displaceParent =
        store.findEnclosingFolderId(target.parentId) ?? BUFFER_ROOT_ID;
      const existingDest = store.agentsOf(displaceParent);
      let nextRank = existingDest.length > 0 ? existingDest[0].rank / 2 : 1;
      for (const ag of existingAgents) {
        const updatedAg = ag.copy();
        updatedAg.replace({
          parent_id: displaceParent,
          pending_dispatch: false,
          rank: nextRank,
        });
        changes.push(ag.changeFrom(updatedAg));
        nextRank /= 2;
      }
    }

    if (target.humanAssignee !== SELF_ASSIGNEE_URI) {
      const updatedTarget = target.copy();
      updatedTarget.replace({ human_assignee: SELF_ASSIGNEE_URI });
      changes.push(target.changeFrom(updatedTarget));
    }

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
      return true;
    }
    return false;
  }

  @action
  setSelfName(state: AppViewState, name: string): void {
    const clean = name.trim();
    if (!clean) return;
    state.selfName = clean;
  }

  /**
   * Pull all unplaced active T3 Agents into the Buffer.
   */
  @action
  pullUnplacedAgents(state: AppViewState): number {
    const unplaced = state.unplacedAgents;
    if (unplaced.length === 0) return 0;

    const store = triage.storage.store;
    const existing = store.agentsOf(BUFFER_ROOT_ID);
    let nextRank = existing.length > 0 ? existing[existing.length - 1].rank + 1 : 1;

    const changes: Change[] = [];
    for (const agView of unplaced) {
      const ag = store.getAgent(agView.id);
      if (!ag) continue;
      const updated = ag.copy();
      updated.replace({
        parent_id: BUFFER_ROOT_ID,
        pending_dispatch: false,
        rank: nextRank,
      });
      nextRank += 1;
      changes.push(ag.changeFrom(updated));
    }

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }
    return changes.length;
  }

  @action
  setAgentReadState(_state: AppViewState, threadId: string, read: boolean): void {
    const store = triage.storage.store;
    const agent = store.getAgent(threadId);
    if (!(agent instanceof T3Thread)) return;

    const nextMeta: Record<string, unknown> = { ...(agent.metadata || {}) };
    if (read) {
      const nowMs = Date.now();
      const updatedMs = agent.updatedAt ? Date.parse(agent.updatedAt) : Number.NaN;
      const readAtIso = new Date(
        Number.isFinite(updatedMs) ? Math.max(nowMs, updatedMs) : nowMs
      ).toISOString();
      nextMeta.tt_read_at = readAtIso;
      delete nextMeta.tt_manual_unread;
    } else {
      nextMeta.tt_manual_unread = true;
    }

    const isWaiting = Boolean(agent.pendingRequest) || agent.rawStatus === "waiting";
    const isError = agent.rawStatus === "failed";
    const nextUnread =
      !agent.settled && !agent.snoozed && !agent.isRunning && !isWaiting && !read;

    let nextDisplay = agent.displayState;
    if (agent.settled) {
      nextDisplay = "settled";
    } else if (isWaiting) {
      nextDisplay = "waiting";
    } else if (agent.isRunning) {
      nextDisplay = "running";
    } else if (isError) {
      nextDisplay = "error";
    } else if (agent.snoozed) {
      nextDisplay = "frozen";
    } else {
      nextDisplay = nextUnread ? "done" : "regular";
    }

    const updated = agent.copy();
    updated.replace({
      metadata: nextMeta,
      unread: nextUnread,
      display_state: nextDisplay,
    });
    store.updateOne(updated);
  }
}

export const noteActions = new NoteActions();
