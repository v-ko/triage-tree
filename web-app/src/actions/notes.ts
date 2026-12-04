import { runInAction } from "mobx";
import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { ensureTaskItemInStore } from "./tree";
import { T3Thread, UNPLACED_AGENTS_ROOT_ID } from "../model/Agent";
import {
  isLocalT3Ref,
  normalizeResourceUri,
  Note,
  parseFileUri,
  type T3ThreadRef,
} from "../model/Note";
import { Folder } from "../model/Folder";
import {
  BUFFER_ROOT_ID,
  SELF_ASSIGNEE_URI,
  TaskItem,
  TREE_ROOT_ID,
} from "../model/TaskItem";
import { TreeNode } from "../model/TreeNode";
import type { LocalDocOpenMode } from "../services/DocsService";
import type { T3StateAction } from "../services/T3Service";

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
  | "test"
  | "assess"
  | "plan"
  | "continue"
  | "next-step";

export function defaultDispatchKindForItem(opts: {
  isDone: boolean;
  isReviewNeeded: boolean;
  isTestingNeeded?: boolean;
  isReady: boolean;
  isInProgressExplicit: boolean;
  isFrozen: boolean;
  isRejected: boolean;
}): AgentDispatchKind | null {
  if (opts.isDone) return null;
  if (opts.isReviewNeeded) return "review";
  if (opts.isTestingNeeded) return "test";
  if (opts.isReady) return "implement";
  if (opts.isInProgressExplicit) return "continue";
  if (opts.isFrozen || opts.isRejected) return "plan";
  return "assess";
}

export function formatAgentDispatchPrompt(
  state: AppViewState,
  item: TaskItem,
  kind: AgentDispatchKind
): string {
  const chain = [...state.getAncestorChain(item.parentId), item.title].filter(Boolean);
  const openBlockers = state
    .getOpenBlockerIds(item.id)
    .map((bid) => state.getTreeNode(bid)?.title)
    .filter((t): t is string => Boolean(t));

  const introByKind: Record<AgentDispatchKind, string> = {
    implement: `You have been assigned to implement TriageTree issue \`${item.id}\`: **${item.title}**`,
    review: `You have been assigned to review TriageTree issue \`${item.id}\`: **${item.title}**`,
    test: `You have been assigned to test TriageTree issue \`${item.id}\`: **${item.title}**`,
    assess: `You have been assigned to assess TriageTree issue \`${item.id}\`: **${item.title}**`,
    plan: `You have been assigned to triage & plan TriageTree issue \`${item.id}\`: **${item.title}**`,
    continue: `You have been assigned to continue TriageTree issue \`${item.id}\`: **${item.title}**`,
    "next-step": `You have been assigned to TriageTree issue \`${item.id}\`: **${item.title}**`,
  };

  const directiveByKind: Record<AgentDispatchKind, string> = {
    implement:
      "Please start implementing this issue. Update its status to `in-progress` when you start and `testing-needed` when done, and commit your changes at the end.",
    review: "Please review the completed work for this issue and report any findings.",
    test: "Please test and verify the implementation for this issue and report any problems.",
    assess: "Please assess this issue, inspect the relevant context, clarify open questions, and report back before implementing.",
    plan: "Please inspect the relevant context, clarify open questions, and propose a plan before implementing.",
    continue:
      "Please check the current progress and continue implementing the remaining work. Commit your changes at the end of the implementation.",
    "next-step": "Please inspect the context and take or propose the next step for this issue.",
  };

  const lines = [introByKind[kind]];
  if (chain.length > 1) {
    lines.push(`Path: ${chain.join(" › ")}`);
  }
  if (openBlockers.length > 0) {
    lines.push(`Open blockers: ${openBlockers.join(", ")}`);
  }
  if (item.description.trim()) {
    lines.push("", "Description:", item.description.trim());
  }
  lines.push("", directiveByKind[kind]);
  return lines.join("\n");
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

  async openT3Chat(state: AppViewState, threadId: string): Promise<void> {
    if (!threadId) return;
    try {
      await triage.t3.openChatWindow(threadId);
    } catch (err) {
      const fullMsg = err instanceof Error ? err.message : String(err);
      console.error("[TriageTree] Failed to open Chat window:", fullMsg, err);
      const lines = fullMsg
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const summary =
        lines.length > 1
          ? `${lines[0]} — ${lines[lines.length - 1]} (full details in console)`
          : fullMsg;
      this.setStatusBanner(
        state,
        { kind: "error", message: `Could not open Chat window: ${summary}` },
        10000
      );
    }
  }

  @action
  addBufferNote(_state: AppViewState, text: string): Note | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const existing = triage.storage.store.notesOf(BUFFER_ROOT_ID);
    const rank = TreeNode.getNewRankAt(existing, 0);
    const note = Note.create({
      parentId: BUFFER_ROOT_ID,
      rank,
      text: trimmed,
    });
    triage.storage.store.insertOne(note);
    return note;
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
    state.selectedId = note.id;
    state.selectedIds = new Set([note.id]);
    state.rangeAnchorId = note.id;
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
      const prompt = formatAgentDispatchPrompt(state, targetNode, "next-step");
      void triage.t3.sendPrompt(agent.id, prompt).catch((err) => {
        console.error("Failed to send T3 assignment message:", err);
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

  async dispatchAssignedAgent(
    state: AppViewState,
    itemId: string,
    kind: AgentDispatchKind,
    opts?: { force?: boolean }
  ): Promise<void> {
    const store = triage.storage.store;
    const item = store.getItem(itemId);
    if (!item) return;
    const agent = store.agentsOf(item.id)[0];
    if (!agent || !(agent instanceof T3Thread)) return;

    try {
      const res = await triage.worktrees.dispatchIssue(item.id, kind, Boolean(opts?.force));
      if (res.status === "queued") {
        const holder = res.locked_by_title ? ` (locked by "${res.locked_by_title}")` : "";
        this.setStatusBanner(
          state,
          { kind: "info", message: `Queued ${kind} for "${item.title}"${holder}` },
          4000
        );
      } else if (res.locked_notice) {
        this.setStatusBanner(
          state,
          {
            kind: "info",
            message: `Sent ${kind} with read-only worktree lock reminder`,
          },
          4000
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusBanner(state, { kind: "error", message: msg }, 7000);
      throw err;
    }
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

  async setT3ThreadState(
    threadId: string,
    stateAction: T3StateAction,
    opts?: { snoozedUntil?: string }
  ): Promise<void> {
    await triage.t3.updateThreadState(threadId, stateAction, opts);
  }

  async renameT3Agent(
    threadId: string,
    opts: { title?: string; randomName?: boolean }
  ): Promise<string> {
    const res = await triage.t3.renameThread(threadId, opts);
    return res.title;
  }

  async forkAgentToItem(
    state: AppViewState,
    sourceThreadId: string,
    targetItemId: string
  ): Promise<void> {
    if (!state.t3Connected) {
      this.setStatusBanner(
        state,
        { kind: "error", message: "Cannot fork agent — not connected to local T3 Code server." },
        5000
      );
      return;
    }
    this.setStatusBanner(state, { kind: "info", message: "Forking agent…" });
    try {
      await triage.t3.forkThread(sourceThreadId, { targetItemId, notify: false });
      this.setStatusBanner(state, null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusBanner(state, { kind: "error", message: `Fork failed: ${msg}` }, 6000);
    }
  }

  async forkAgentToBuffer(
    state: AppViewState,
    sourceThreadId: string
  ): Promise<void> {
    if (!state.t3Connected) {
      this.setStatusBanner(
        state,
        { kind: "error", message: "Cannot fork agent — not connected to local T3 Code server." },
        5000
      );
      return;
    }
    this.setStatusBanner(state, { kind: "info", message: "Forking agent…" });
    try {
      await triage.t3.forkThread(sourceThreadId, { addToBuffer: true });
      this.setStatusBanner(state, null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusBanner(state, { kind: "error", message: `Fork failed: ${msg}` }, 6000);
    }
  }

  async openLocalDoc(
    state: AppViewState,
    uri: string,
    mode: LocalDocOpenMode = "gr"
  ): Promise<void> {
    try {
      const res = await triage.docs.openLocalDoc(uri, mode);
      if (mode === "gr" && res.opened_via === "vscode-fallback") {
        const why = res.fallback_reason ? ` (${res.fallback_reason})` : "";
        this.setStatusBanner(
          state,
          { kind: "info", message: `Opened in VS Code${why}` },
          4000
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusBanner(
        state,
        { kind: "error", message: `Could not open document: ${msg}` },
        6000
      );
    }
  }

  async pickAndAttachLocalDoc(
    state: AppViewState,
    parentId: string
  ): Promise<Note | null> {
    try {
      const startDir = state.getBoundT3WorkspaceRoot(parentId) ?? undefined;
      const res = await triage.docs.pickLocalFile(startDir);
      if (res.cancelled || !res.uri) return null;
      if (parentId !== TREE_ROOT_ID && !triage.storage.store.getNode(parentId)) {
        this.setStatusBanner(
          state,
          { kind: "info", message: "Target item was deleted — link skipped." },
          4000
        );
        return null;
      }
      return this.addNote(state, parentId, res.uri, "");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusBanner(
        state,
        { kind: "error", message: `File picker failed: ${msg}` },
        6000
      );
      return null;
    }
  }

  async deleteLocalDocFile(state: AppViewState, noteId: string): Promise<void> {
    const note = triage.storage.store.getNote(noteId);
    if (!note || !note.url) return;
    const label = note.fileBasename || note.url;
    await triage.docs.deleteLocalDoc(note.url);
    this.deleteNote(state, noteId);
    this.setStatusBanner(
      state,
      { kind: "info", message: `Permanently deleted ${label}` },
      4000
    );
  }

  async openInT3(
    state: AppViewState,
    ref: T3ThreadRef,
    fallbackWebUrl?: string | null
  ): Promise<void> {
    const envId = ref.environmentId || state.t3EnvironmentId;
    try {
      await triage.t3.openThreadInT3(ref.threadId, envId);
      runInAction(() => {
        state.t3ActiveThreadId = ref.threadId;
      });
    } catch {
      if (fallbackWebUrl) {
        window.open(fallbackWebUrl, "_blank", "noopener,noreferrer");
      }
    }
  }

  /**
   * Unified entry point for opening any T3 thread/agent across the app.
   * Respects the synced UserSettings `thread_open_target` ("triage-tree" | "t3").
   * Remote threads (different T3 environment) always open in T3.
   */
  async openThread(
    state: AppViewState,
    ref: T3ThreadRef,
    fallbackWebUrl?: string | null
  ): Promise<void> {
    if (
      state.threadOpenTarget === "triage-tree" &&
      isLocalT3Ref(ref, state.t3EnvironmentId)
    ) {
      await this.openT3Chat(state, ref.threadId);
      return;
    }
    await this.openInT3(state, ref, fallbackWebUrl);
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

  async setT3ThreadTargetState(
    state: AppViewState,
    threadId: string,
    target: T3TargetState,
    opts?: { snoozedUntil?: string }
  ): Promise<void> {
    const agent = state.agentsById.get(threadId);
    if (target === "cancel") {
      await triage.t3.cancelTurn(threadId);
      return;
    }
    if (target === "frozen") {
      if (agent?.settled) {
        await triage.t3.updateThreadState(threadId, "unsettle");
      }
      await triage.t3.updateThreadState(threadId, "snooze", {
        snoozedUntil: opts?.snoozedUntil,
      });
      return;
    }
    if (target === "settled") {
      if (agent?.snoozed) {
        await triage.t3.updateThreadState(threadId, "unsnooze");
      }
      await triage.t3.updateThreadState(threadId, "settle");
      return;
    }
    if (target === "archive" || target === "unarchive") {
      await triage.t3.updateThreadState(threadId, target);
      return;
    }
    if (target === "regular") {
      this.setAgentReadState(state, threadId, true);
      if (agent?.settled) {
        await triage.t3.updateThreadState(threadId, "unsettle");
      }
      if (agent?.snoozed) {
        await triage.t3.updateThreadState(threadId, "unsnooze");
      }
      return;
    }
    if (target === "done") {
      this.setAgentReadState(state, threadId, false);
      if (agent?.settled) {
        await triage.t3.updateThreadState(threadId, "unsettle");
      }
      if (agent?.snoozed) {
        await triage.t3.updateThreadState(threadId, "unsnooze");
      }
    }
  }
}

export const noteActions = new NoteActions();
