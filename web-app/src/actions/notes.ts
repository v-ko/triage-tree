import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { AppViewState, NoteViewState } from "../AppViewState";
import { triage } from "../facade";
import {
  isLocalT3Ref,
  normalizeResourceUri,
  Note,
  parseT3ThreadUri,
  sameT3AgentUri,
  type T3ThreadRef,
} from "../model/Note";
import {
  BUFFER_ROOT_ID,
  isArchivedMeta,
  isSelfAssigneeUri,
  SELF_ASSIGNEE_URI,
  TaskItem,
  TREE_ROOT_ID,
} from "../model/TaskItem";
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
  | "plan"
  | "continue"
  | "next-step";

export function defaultDispatchKindForItem(opts: {
  isDone: boolean;
  isReady: boolean;
  isInProgressExplicit: boolean;
  isFrozen: boolean;
  isRejected: boolean;
}): AgentDispatchKind {
  if (opts.isDone) return "review";
  if (opts.isReady) return "implement";
  if (opts.isInProgressExplicit) return "continue";
  if (opts.isFrozen || opts.isRejected) return "plan";
  return "next-step";
}

export function formatAgentDispatchPrompt(
  state: AppViewState,
  item: TaskItem,
  kind: AgentDispatchKind
): string {
  const chain = [...state.getAncestorChain(item.parentId), item.title].filter(Boolean);
  const openBlockers = state
    .getOpenBlockerIds(item.id)
    .map((bid) => state.itemsById.get(bid)?.title)
    .filter((t): t is string => Boolean(t));

  const introByKind: Record<AgentDispatchKind, string> = {
    implement: `You have been assigned to implement TriageTree issue \`${item.id}\`: **${item.title}**`,
    review: `You have been assigned to review TriageTree issue \`${item.id}\`: **${item.title}**`,
    plan: `You have been assigned to triage & plan TriageTree issue \`${item.id}\`: **${item.title}**`,
    continue: `You have been assigned to continue TriageTree issue \`${item.id}\`: **${item.title}**`,
    "next-step": `You have been assigned to TriageTree issue \`${item.id}\`: **${item.title}**`,
  };

  const directiveByKind: Record<AgentDispatchKind, string> = {
    implement: "Please start implementing this issue.",
    review: "Please review the completed work for this issue and report any findings.",
    plan: "Please inspect the relevant context, clarify open questions, and propose a plan before implementing.",
    continue: "Please check the current progress and continue implementing the remaining work.",
    "next-step": "Please inspect the context and take or propose the next step for this issue.",
  };

  const lines = [introByKind[kind]];
  if (chain.length > 1) {
    lines.push(`Path: ${chain.join(" › ")}`);
  }
  if (openBlockers.length > 0) {
    lines.push(`Open blockers: ${openBlockers.join(", ")}`);
  }
  if (item.notes.trim()) {
    lines.push("", "Description:", item.notes.trim());
  }
  lines.push("", directiveByKind[kind]);
  return lines.join("\n");
}

const sameAgentRef = sameT3AgentUri;

function isEffectivelyArchivedInStore(itemId: string): boolean {
  const store = triage.storage.store;
  let cur = store.getItem(itemId);
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (isArchivedMeta(cur.metadata)) return true;
    cur = store.getItem(cur.parentId);
  }
  return false;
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
  openT3Chat(state: AppViewState, threadId: string): void {
    if (!threadId) return;
    if (state.activeChatThreadId === threadId) {
      state.activeChatThreadId = null;
      return;
    }
    state.activeChatThreadId = threadId;

    // Opening a T3 "done" (unread) thread in the split chat marks it read in T3
    const live = state.t3ThreadsById.get(threadId);
    if (live && live.unread) {
      void triage.t3.updateThreadState(threadId, "visit").catch(() => {
        // Non-fatal if T3 is offline
      });
    }
  }

  @action
  openNoteChat(state: AppViewState, note: NoteViewState): void {
    const ref = note.t3Ref;
    if (!ref || !isLocalT3Ref(ref, state.t3EnvironmentId)) return;
    this.openT3Chat(state, ref.threadId);
  }

  @action
  closeChat(state: AppViewState): void {
    state.activeChatThreadId = null;
  }

  @action
  setChatWidth(state: AppViewState, width: number): void {
    state.chatWidth = width;
  }

  @action
  addBufferNote(_state: AppViewState, text: string): Note | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const existing = triage.storage.store.notesOf(BUFFER_ROOT_ID);
    const rank = TaskItem.getNewRankAt(existing, 0);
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
    const siblings = triage.storage.store.notesOf(targetParent);
    const rank = TaskItem.getNewRankAt(siblings, siblings.length);
    const normUrl = url.trim() ? normalizeResourceUri(url, state.t3EnvironmentId) : "";
    const meta: Record<string, unknown> = {};
    if (notes.trim()) meta.notes = notes.trim();
    const note = Note.create({
      parentId: targetParent,
      rank,
      text: text.trim(),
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
    const siblings = triage.storage.store.notesOf(newParentId);
    const rank = TaskItem.getNewRankAt(siblings, siblings.length);
    note.replace({ parent_id: newParentId, rank, modified: new Date().toISOString() });
    triage.storage.store.updateOne(note);
    if (newParentId !== TREE_ROOT_ID) {
      state.collapsedIds.delete(newParentId);
    }
  }

  /**
   * Promote a plain-text buffer Note into a Tree TaskItem atomically when dropped onto the Tree.
   */
  @action
  promoteNoteToTree(
    state: AppViewState,
    noteId: string,
    targetId: string | null,
    position: "before" | "after" | "into"
  ): TaskItem | null {
    const store = triage.storage.store;
    const note = store.getNote(noteId);
    if (!note) return null;

    let parentId = TREE_ROOT_ID;
    let insertIdx: number | null = null;
    if (targetId) {
      const target = store.getItem(targetId);
      if (target) {
        if (position === "into") {
          parentId = target.id;
        } else {
          parentId = target.parentId;
          const sibs = store.childrenOf(parentId);
          const idx = sibs.findIndex((s) => s.id === target.id);
          if (idx >= 0) insertIdx = position === "before" ? idx : idx + 1;
        }
      }
    }

    const siblings = store.childrenOf(parentId);
    const rank = TaskItem.getNewRankAt(
      siblings,
      insertIdx !== null ? insertIdx : siblings.length
    );

    const rawText = note.text || note.url || "Untitled item";
    const meta: Record<string, string> = {};
    for (const [k, v] of Object.entries(note.metadata)) {
      if (v !== undefined && v !== null) meta[k] = String(v);
    }
    const task = TaskItem.create(parentId, rawText, rank, "", meta);

    const delta = Delta.fromChanges([Change.delete(note), Change.create(task)]);
    store.applyDelta(delta);

    if (parentId !== TREE_ROOT_ID) {
      state.collapsedIds.delete(parentId);
    }
    state.selectedId = task.id;
    state.selectedIds = new Set([task.id]);
    return task;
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
    const rank = TaskItem.getNewRankAt(sibs, insertIdx);
    note.replace({ parent_id: BUFFER_ROOT_ID, rank, modified: new Date().toISOString() });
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
    note.replace({ content: nextContent, modified: new Date().toISOString() });
    triage.storage.store.updateOne(note);
  }

  @action
  deleteNote(_state: AppViewState, noteId: string): void {
    const note = triage.storage.store.getNote(noteId);
    if (!note) return;
    triage.storage.store.removeOne(note);
  }

  /**
   * Assign a T3 agent (or arbitrary URI) to a single TaskItem issue.
   * Enforces:
   * - Single assignee per issue (any displaced assignee returns to Buffer as a Note)
   * - Agent moves cleanly from any previous issue / source Note (no duplicate attachment)
   * - Sends an assignment prompt into the agent's local T3 chat when newly assigned
   */
  @action
  assignAgentToItem(
    state: AppViewState,
    targetItemId: string,
    opts: {
      uri: string;
      title?: string;
      sourceNoteId?: string;
      sourceItemId?: string;
      notify?: boolean;
    }
  ): boolean {
    const store = triage.storage.store;
    const target = store.getItem(targetItemId);
    if (!target) return false;

    const normUri = normalizeResourceUri(opts.uri, state.t3EnvironmentId);
    if (!normUri) return false;
    const isHuman = isSelfAssigneeUri(normUri);
    const ref = isHuman ? null : parseT3ThreadUri(normUri);
    const live =
      ref && isLocalT3Ref(ref, state.t3EnvironmentId)
        ? state.t3ThreadsById.get(ref.threadId) ?? null
        : null;
    const resolvedTitle = isHuman
      ? (opts.title || "").trim() || state.selfName || "Me"
      : (live?.title && live.title !== "New thread" ? live.title : "") ||
        (opts.title || "").trim() ||
        live?.title ||
        "";

    const alreadyAssignedHere = sameAgentRef(
      target.metadata.assignee || "",
      normUri,
      state.t3EnvironmentId
    );

    const changes: Change[] = [];
    const seenIds = new Set<string>();

    // Remove source note (if dragged from Buffer or legacy tree attachment)
    if (opts.sourceNoteId) {
      const srcNote = store.getNote(opts.sourceNoteId);
      if (srcNote && !seenIds.has(srcNote.id)) {
        seenIds.add(srcNote.id);
        changes.push(Change.delete(srcNote));
      }
    }

    // Remove any duplicate buffer Note for this exact agent URI
    if (!isHuman) {
      for (const bufNote of store.notesOf(BUFFER_ROOT_ID)) {
        if (seenIds.has(bufNote.id)) continue;
        if (bufNote.url && sameAgentRef(bufNote.url, normUri, state.t3EnvironmentId)) {
          seenIds.add(bufNote.id);
          changes.push(Change.delete(bufNote));
        }
      }
    }

    if (alreadyAssignedHere) {
      if (changes.length > 0) {
        store.applyDelta(Delta.fromChanges(changes));
      }
      return false;
    }

    // For T3 agents: move cleanly from any other issue (one issue per agent).
    // For human ("user:me"): allowed on multiple issues, only clear sourceItemId on explicit drag-move.
    if (isHuman) {
      if (opts.sourceItemId && opts.sourceItemId !== target.id) {
        const srcItem = store.getItem(opts.sourceItemId);
        if (srcItem && isSelfAssigneeUri(srcItem.metadata.assignee)) {
          const nextMeta = { ...srcItem.metadata };
          delete nextMeta.assignee;
          delete nextMeta["assignee-title"];
          delete nextMeta["assignee-pending"];
          const updated = srcItem.copy();
          updated.replace({ metadata: nextMeta });
          seenIds.add(srcItem.id);
          changes.push(srcItem.changeFrom(updated));
        }
      }
    } else {
      for (const entity of store.find({})) {
        if (!(entity instanceof TaskItem) || entity.id === target.id) continue;
        // Archived items keep their historical assignee and do not occupy the agent
        if (isEffectivelyArchivedInStore(entity.id)) continue;
        const prev = entity.metadata.assignee || "";
        if (prev && sameAgentRef(prev, normUri, state.t3EnvironmentId)) {
          const nextMeta = { ...entity.metadata };
          delete nextMeta.assignee;
          delete nextMeta["assignee-title"];
          delete nextMeta["assignee-pending"];
          const updated = entity.copy();
          updated.replace({ metadata: nextMeta });
          seenIds.add(entity.id);
          changes.push(entity.changeFrom(updated));
        }
      }
    }

    // If target already has a different T3 agent assignee, return that displaced agent to Buffer
    const displacedUri = target.metadata.assignee || "";
    if (
      displacedUri &&
      !isSelfAssigneeUri(displacedUri) &&
      !sameAgentRef(displacedUri, normUri, state.t3EnvironmentId)
    ) {
      const displacedRef = parseT3ThreadUri(displacedUri);
      const displacedLive =
        displacedRef && isLocalT3Ref(displacedRef, state.t3EnvironmentId)
          ? state.t3ThreadsById.get(displacedRef.threadId) ?? null
          : null;
      const displacedTitle =
        (displacedLive?.title && displacedLive.title !== "New thread"
          ? displacedLive.title
          : "") ||
        target.metadata["assignee-title"] ||
        displacedLive?.title ||
        "";
      const existingBuf = store.notesOf(BUFFER_ROOT_ID);
      const rank = TaskItem.getNewRankAt(existingBuf, 0);
      const returnedNote = Note.create({
        parentId: BUFFER_ROOT_ID,
        rank,
        text: displacedTitle,
        url: displacedUri,
      });
      changes.push(Change.create(returnedNote));
    }

    // Set single assignee on target TaskItem
    const shouldNotifyNow = Boolean(opts.notify);
    const isLocalAgent = Boolean(!isHuman && ref && isLocalT3Ref(ref, state.t3EnvironmentId));
    const targetMeta = { ...target.metadata, assignee: normUri };
    if (resolvedTitle) targetMeta["assignee-title"] = resolvedTitle;
    else delete targetMeta["assignee-title"];
    if (isLocalAgent && !shouldNotifyNow) {
      targetMeta["assignee-pending"] = "true";
    } else {
      delete targetMeta["assignee-pending"];
    }
    const updatedTarget = target.copy();
    updatedTarget.replace({ metadata: targetMeta });
    changes.push(target.changeFrom(updatedTarget));

    store.applyDelta(Delta.fromChanges(changes));

    // Only dispatch immediately when explicitly requested (drag-and-drop waits for the action button)
    if (shouldNotifyNow && isLocalAgent && ref && state.t3Connected) {
      const prompt = formatAgentDispatchPrompt(state, updatedTarget, "next-step");
      void triage.t3.sendPrompt(ref.threadId, prompt).catch((err) => {
        console.error("Failed to send T3 assignment message:", err);
      });
    }

    return true;
  }

  @action
  dismissAssigneePending(_state: AppViewState, itemId: string): void {
    const store = triage.storage.store;
    const item = store.getItem(itemId);
    if (!item || !item.metadata["assignee-pending"]) return;
    const nextMeta = { ...item.metadata };
    delete nextMeta["assignee-pending"];
    const updated = item.copy();
    updated.replace({ metadata: nextMeta });
    store.updateOne(updated);
  }

  async dispatchAssignedAgent(
    state: AppViewState,
    itemId: string,
    kind: AgentDispatchKind
  ): Promise<void> {
    const store = triage.storage.store;
    const item = store.getItem(itemId);
    if (!item || !item.metadata.assignee) return;
    const ref = parseT3ThreadUri(item.metadata.assignee);
    if (!ref || !isLocalT3Ref(ref, state.t3EnvironmentId)) return;

    const prompt = formatAgentDispatchPrompt(state, item, kind);
    await triage.t3.sendPrompt(ref.threadId, prompt);
    this.dismissAssigneePending(state, itemId);
  }

  @action
  unassignItem(
    state: AppViewState,
    itemId: string,
    returnToBuffer: boolean = false
  ): void {
    const store = triage.storage.store;
    const item = store.getItem(itemId);
    if (!item || !item.metadata.assignee) return;

    const prevUri = item.metadata.assignee;
    const prevRef = parseT3ThreadUri(prevUri);
    const live =
      prevRef && isLocalT3Ref(prevRef, state.t3EnvironmentId)
        ? state.t3ThreadsById.get(prevRef.threadId) ?? null
        : null;
    const prevTitle =
      (live?.title && live.title !== "New thread" ? live.title : "") ||
      item.metadata["assignee-title"] ||
      live?.title ||
      "";

    const nextMeta = { ...item.metadata };
    delete nextMeta.assignee;
    delete nextMeta["assignee-title"];
    delete nextMeta["assignee-pending"];
    const updated = item.copy();
    updated.replace({ metadata: nextMeta });

    const changes: Change[] = [item.changeFrom(updated)];
    if (returnToBuffer && !isSelfAssigneeUri(prevUri)) {
      const alreadyInBuf = store
        .notesOf(BUFFER_ROOT_ID)
        .some((n) => n.url && sameAgentRef(n.url, prevUri, state.t3EnvironmentId));
      if (!alreadyInBuf) {
        const existingBuf = store.notesOf(BUFFER_ROOT_ID);
        const rank = TaskItem.getNewRankAt(existingBuf, 0);
        changes.push(
          Change.create(
            Note.create({
              parentId: BUFFER_ROOT_ID,
              rank,
              text: prevTitle,
              url: prevUri,
            })
          )
        );
      }
    }

    store.applyDelta(Delta.fromChanges(changes));
  }

  @action
  assignSelfToItem(state: AppViewState, itemId: string): boolean {
    return this.assignAgentToItem(state, itemId, {
      uri: SELF_ASSIGNEE_URI,
      title: state.selfName || "Me",
      notify: false,
    });
  }

  @action
  setSelfName(state: AppViewState, name: string): void {
    const clean = name.trim();
    if (!clean) return;
    state.selfName = clean;
    const store = triage.storage.store;
    const changes: Change[] = [];
    for (const entity of store.find({})) {
      if (!(entity instanceof TaskItem)) continue;
      if (!isSelfAssigneeUri(entity.metadata.assignee)) continue;
      if (entity.metadata["assignee-title"] === clean) continue;
      const updated = entity.copy();
      updated.replace({ metadata: { ...entity.metadata, "assignee-title": clean } });
      changes.push(entity.changeFrom(updated));
    }
    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }
  }

  @action
  importUnattachedT3ThreadsToBuffer(state: AppViewState): number {
    const threads = state.unattachedT3Threads;
    if (threads.length === 0) return 0;

    const existing = triage.storage.store.notesOf(BUFFER_ROOT_ID);
    let nextRank =
      existing.length > 0 ? existing[existing.length - 1].rank + 1 : 1;

    for (const thread of threads) {
      const url = normalizeResourceUri(
        `t3-thread://${encodeURIComponent(thread.thread_id)}`,
        state.t3EnvironmentId
      );
      const note = Note.create({
        parentId: BUFFER_ROOT_ID,
        rank: nextRank,
        text: thread.title || "",
        url,
      });
      triage.storage.store.insertOne(note);
      nextRank += 1;
    }
    return threads.length;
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

  async openInT3(
    state: AppViewState,
    ref: T3ThreadRef,
    fallbackWebUrl?: string | null
  ): Promise<void> {
    const envId = ref.environmentId || state.t3EnvironmentId;
    try {
      await triage.t3.openThreadInT3(ref.threadId, envId);
    } catch {
      if (fallbackWebUrl) {
        window.open(fallbackWebUrl, "_blank", "noopener,noreferrer");
      }
    }
  }

  /**
   * Transition a local T3 thread cleanly to any user-selectable state
   * (handles unsettling / unsnoozing first when switching between states).
   */
  async setT3ThreadTargetState(
    state: AppViewState,
    threadId: string,
    target: T3TargetState,
    opts?: { snoozedUntil?: string }
  ): Promise<void> {
    const live = state.t3ThreadsById.get(threadId);
    if (target === "cancel") {
      await triage.t3.cancelTurn(threadId);
      return;
    }
    if (target === "frozen") {
      if (live?.settled) {
        await triage.t3.updateThreadState(threadId, "unsettle");
      }
      await triage.t3.updateThreadState(threadId, "snooze", {
        snoozedUntil: opts?.snoozedUntil,
      });
      return;
    }
    if (target === "settled") {
      if (live?.snoozed) {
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
      if (live?.settled) {
        await triage.t3.updateThreadState(threadId, "unsettle");
      }
      if (live?.snoozed) {
        await triage.t3.updateThreadState(threadId, "unsnooze");
      }
      await triage.t3.updateThreadState(threadId, "visit");
      return;
    }
    if (target === "done") {
      if (live?.settled) {
        await triage.t3.updateThreadState(threadId, "unsettle");
      }
      if (live?.snoozed) {
        await triage.t3.updateThreadState(threadId, "unsnooze");
      }
      await triage.t3.updateThreadState(threadId, "mark_unread");
    }
  }
}

export const noteActions = new NoteActions();
