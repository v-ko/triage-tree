/**
 * Synchronous actions for `DetailPane` atomic draft commits and same-ID node kind conversions.
 */
import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { Folder, type FolderBackground, normalizeFolderBackground } from "../model/Folder";
import { joinNoteTitleAndBody, normalizeResourceUri, Note } from "../model/Note";
import {
  formatPeriodDays,
  type IssueStatus,
  type ItemKind,
  normalizeImportance,
  normalizeLeewaySpec,
  normalizePeriodSpec,
  parsePeriodDays,
  TaskItem,
  todayIso,
} from "../model/TaskItem";
import { ProjectWorkspace, projectWorkspaceId } from "../model/Worktree";
import { advanceReviewAfterMutation, captureReviewSnapshot } from "./review";
import {
  buildAgentRescueChanges,
  pendingDispatchChangesForStatus,
  pruneHiddenPrivateUiState,
} from "./treeHelpers";

export type EditableItemKind = ItemKind | "project" | "periodic";

export interface DetailDraft {
  title: string;
  description: string;
  url: string;
  kind: EditableItemKind;
  status: IssueStatus;
  done: boolean;
  importance: number | null;
  frozen: boolean;
  hot: boolean;
  leewayUntil: string;
  period: string;
  periodDays: string;
  periodAnchor: string;
  periodLeeway: string;
  t3ProjectId: string;
  repoPath: string;
  background: FolderBackground | null;
  isPrivate: boolean;
  metadata: Record<string, string>;
}

class DetailActions {
  /**
   * Convert a TreeNode in-place (preserving its exact `id`, children, rank, and metadata)
   * between `Folder`, `TaskItem`, and `Note` via SivKit same-ID `Change.update`.
   */
  @action
  setItemKind(state: AppViewState, id: string, kind: EditableItemKind): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing) return;
    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    const wantsFolder = kind === "folder" || kind === "project" || kind === "periodic";
    const wantsProjectFlag = kind === "project";
    const wantsPeriodicFlag = kind === "periodic";

    if (wantsFolder && existing instanceof Folder) {
      if (existing.isProject === wantsProjectFlag && existing.isPeriodic === wantsPeriodicFlag) {
        return;
      }
      if (wantsPeriodicFlag) {
        const period = normalizePeriodSpec(existing.period) || "1w";
        const periodAnchor = existing.periodAnchor || todayIso();
        existing.replace({
          is_project: false,
          is_periodic: true,
          period,
          period_days: existing.periodDays,
          period_anchor: periodAnchor,
          period_leeway: existing.periodLeeway,
          done: false,
        });
      } else {
        existing.replace({
          is_project: wantsProjectFlag,
          is_periodic: false,
          period: null,
          period_days: null,
          period_anchor: null,
          period_leeway: null,
        });
      }
      store.updateOne(existing);
      if (reviewSnap) advanceReviewAfterMutation(state, reviewSnap);
      return;
    }
    if (kind === "issue" && existing instanceof TaskItem) return;
    if (kind === "note" && existing instanceof Note) return;

    const title = existing instanceof Note ? existing.titleLine : existing.title;
    let description = existing instanceof Note ? existing.bodyText : existing.description;
    if (
      existing instanceof Note &&
      existing.url &&
      title !== existing.url &&
      !description.includes(existing.url)
    ) {
      description = description ? `${description}\n\n${existing.url}` : existing.url;
    }
    const strMeta: Record<string, string> = {};
    for (const [k, v] of Object.entries(existing.metadata)) {
      if (v !== undefined && v !== null) strMeta[k] = String(v);
    }

    const changes: Change[] = [];
    if (wantsFolder) {
      const defPeriod = wantsPeriodicFlag ? "1w" : null;
      const defAnchor = wantsPeriodicFlag ? todayIso() : null;
      const folder = Folder.create({
        id: existing.id,
        parentId: existing.parentId,
        title,
        rank: existing.rank,
        createdAt: existing.createdAt,
        description,
        isProject: wantsProjectFlag,
        isPeriodic: wantsPeriodicFlag,
        period: defPeriod,
        periodDays: null,
        periodAnchor: defAnchor,
        periodLeeway: null,
        done: !wantsPeriodicFlag && existing instanceof TaskItem ? existing.status === "done" : false,
        importance: existing instanceof TaskItem ? existing.importance : null,
        frozen: existing instanceof TaskItem ? existing.frozen : false,
        leewayUntil: wantsPeriodicFlag ? null : existing instanceof TaskItem ? existing.leewayUntil : null,
        leewaySince: wantsPeriodicFlag ? null : existing instanceof TaskItem ? existing.leewaySince : null,
        dependsOn: existing instanceof TaskItem ? existing.dependsOn : [],
        isPrivate: existing.isPrivate,
        archivedAt: existing.archivedAt,
        metadata: strMeta,
      });
      changes.push(existing.changeFrom(folder));
    } else if (kind === "issue") {
      const task = TaskItem.create(existing.parentId, title, existing.rank, {
        id: existing.id,
        created_at: existing.createdAt,
        description,
        status: existing instanceof Folder && existing.done ? "done" : "",
        importance: existing instanceof Folder ? existing.importance : null,
        frozen: existing instanceof Folder ? existing.frozen : false,
        leeway_until: existing instanceof Folder ? existing.leewayUntil : null,
        leeway_since: existing instanceof Folder ? existing.leewaySince : null,
        depends_on: existing instanceof Folder ? existing.dependsOn : [],
        private: existing.isPrivate,
        archived_at: existing.archivedAt,
        metadata: strMeta,
      });
      changes.push(existing.changeFrom(task));

      if (existing instanceof Folder) {
        const lobbyAgents = store.agentsOf(existing.id);
        changes.push(...buildAgentRescueChanges(store, existing.parentId, lobbyAgents.slice(1)));
      }
    } else {
      const note = Note.create({
        id: existing.id,
        parentId: existing.parentId,
        rank: existing.rank,
        created_at: existing.createdAt,
        text: joinNoteTitleAndBody(title, description),
        private: existing.isPrivate,
        archived_at: existing.archivedAt,
        metadata: strMeta,
      });
      changes.push(existing.changeFrom(note));
      changes.push(...buildAgentRescueChanges(store, existing.parentId, store.agentsOf(existing.id)));
    }

    store.applyDelta(Delta.fromChanges(changes));
    if (reviewSnap) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
  }

  /**
   * Commit all edited fields from `DetailPane` atomically in a single SivKit Delta
   * (supporting same-ID `Note <-> TaskItem <-> Folder` conversions and agent rescue).
   */
  @action
  saveDetailDraft(state: AppViewState, id: string, draft: DetailDraft): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing) return;

    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    const cleanMeta: Record<string, string> = {};
    for (const [k, v] of Object.entries(draft.metadata)) {
      const ck = k.trim();
      if (ck && v !== undefined && v !== null) cleanMeta[ck] = String(v);
    }

    const effFrozen = Boolean(draft.frozen);
    const effHot = !effFrozen && Boolean(draft.hot);
    if (effHot) cleanMeta.hot = "true";
    else delete cleanMeta.hot;

    const cleanUntil = draft.leewayUntil.trim();
    const existingLeewayUntil =
      existing instanceof TaskItem || existing instanceof Folder ? existing.leewayUntil : null;
    const existingLeewaySince =
      existing instanceof TaskItem || existing instanceof Folder ? existing.leewaySince : null;
    const nextDueSince = cleanUntil
      ? existingLeewayUntil === cleanUntil && existingLeewaySince
        ? existingLeewaySince
        : todayIso()
      : null;

    const clampedImp = normalizeImportance(draft.importance);
    const existingDeps =
      existing instanceof TaskItem || existing instanceof Folder ? existing.dependsOn : [];

    // Preserve bookmark URL if promoting a URL Note to TaskItem/Folder
    let resolvedDesc = draft.description;
    if (
      existing instanceof Note &&
      draft.kind !== "note" &&
      existing.url &&
      draft.title.trim() !== existing.url &&
      !resolvedDesc.includes(existing.url)
    ) {
      resolvedDesc = resolvedDesc ? `${resolvedDesc}\n\n${existing.url}` : existing.url;
    }

    const changes: Change[] = [];

    if (draft.kind === "folder" || draft.kind === "project" || draft.kind === "periodic") {
      const isProjectFlag = draft.kind === "project";
      const isPeriodicFlag = draft.kind === "periodic";
      const normPeriod = isPeriodicFlag ? normalizePeriodSpec(draft.period) || "1w" : null;
      const normDays =
        isPeriodicFlag && normPeriod && normPeriod.endsWith("w")
          ? formatPeriodDays(parsePeriodDays(draft.periodDays))
          : "";
      const cleanAnchor = draft.periodAnchor.trim().slice(0, 10);
      const resolvedAnchor = isPeriodicFlag
        ? cleanAnchor && /^\d{4}-\d{2}-\d{2}$/.test(cleanAnchor)
          ? cleanAnchor
          : todayIso()
        : null;
      const resolvedLeeway = isPeriodicFlag ? normalizeLeewaySpec(draft.periodLeeway, false) || null : null;
      const nextDone = isPeriodicFlag ? false : Boolean(draft.done);
      if (nextDone) delete cleanMeta.hot;
      const nextFolder = Folder.create({
        id: existing.id,
        parentId: existing.parentId,
        title: draft.title,
        rank: existing.rank,
        createdAt: existing.createdAt,
        description: resolvedDesc,
        isProject: isProjectFlag,
        isPeriodic: isPeriodicFlag,
        period: normPeriod,
        periodDays: normDays || null,
        periodAnchor: resolvedAnchor,
        periodLeeway: resolvedLeeway,
        done: nextDone,
        importance: clampedImp,
        frozen: nextDone ? false : effFrozen,
        leewayUntil: isPeriodicFlag ? null : cleanUntil || null,
        leewaySince: isPeriodicFlag ? null : nextDueSince,
        dependsOn: existingDeps,
        t3ProjectId: isProjectFlag ? draft.t3ProjectId.trim() || null : null,
        background: isProjectFlag ? normalizeFolderBackground(draft.background) : null,
        isPrivate: draft.isPrivate,
        archivedAt: existing.archivedAt,
        metadata: cleanMeta,
      });
      const ch = existing.changeFrom(nextFolder);
      if (!ch.isEmpty()) changes.push(ch);
    } else if (draft.kind === "issue") {
      const nextStatus: IssueStatus = effFrozen ? "" : draft.status;
      const nextFrozen = !nextStatus && effFrozen;
      if (nextStatus === "done" || nextStatus === "rejected") {
        delete cleanMeta.hot;
      }

      const nextTask = TaskItem.create(existing.parentId, draft.title, existing.rank, {
        id: existing.id,
        created_at: existing.createdAt,
        description: resolvedDesc,
        status: nextStatus,
        importance: clampedImp,
        tomatoes: existing instanceof TaskItem ? existing.tomatoes : 0,
        frozen: nextFrozen,
        leeway_until: cleanUntil || null,
        leeway_since: nextDueSince,
        depends_on: existingDeps,
        human_assignee: existing instanceof TaskItem ? existing.humanAssignee : null,
        last_assignee_name: existing instanceof TaskItem ? existing.lastAssigneeName : null,
        private: draft.isPrivate,
        archived_at: existing.archivedAt,
        external_ref: existing instanceof TaskItem ? existing.externalRef : null,
        metadata: cleanMeta,
      });
      const ch = existing.changeFrom(nextTask);
      if (!ch.isEmpty()) changes.push(ch);
      if (existing instanceof TaskItem) {
        changes.push(
          ...pendingDispatchChangesForStatus(state, store, existing.id, existing.status, nextStatus)
        );
      }

      if (existing instanceof Folder) {
        const lobbyAgents = store.agentsOf(existing.id);
        changes.push(...buildAgentRescueChanges(store, existing.parentId, lobbyAgents.slice(1)));
      }
    } else {
      const nextText = joinNoteTitleAndBody(draft.title, draft.description);
      const rawUrl = draft.url.trim();
      const nextUrl = rawUrl ? normalizeResourceUri(rawUrl, state.t3EnvironmentId) : "";
      const nextNote = Note.create({
        id: existing.id,
        parentId: existing.parentId,
        rank: existing.rank,
        created_at: existing.createdAt,
        text: nextText,
        url: nextUrl || undefined,
        style: existing instanceof Note ? existing.style : undefined,
        private: draft.isPrivate,
        archived_at: existing.archivedAt,
        metadata: cleanMeta,
      });
      if (existing instanceof Note) {
        nextNote.replace({ modified_at: new Date().toISOString() });
      }
      const ch = existing.changeFrom(nextNote);
      if (!ch.isEmpty()) changes.push(ch);

      if (!(existing instanceof Note)) {
        changes.push(...buildAgentRescueChanges(store, existing.parentId, store.agentsOf(existing.id)));
      }
    }

    const wsId = projectWorkspaceId(existing.id);
    const existingWsRaw = store.findOne({ id: wsId });
    const existingWs = existingWsRaw instanceof ProjectWorkspace ? existingWsRaw : null;
    const nextRepoPath = draft.kind === "project" ? draft.repoPath.trim() || null : null;
    if (nextRepoPath === null) {
      if (existingWs) {
        if (!existingWs.worktreesBaseDir) {
          changes.push(Change.delete(existingWs));
        } else if (existingWs.repoPath !== null) {
          const updatedWs = existingWs.copy();
          updatedWs.replace({ repo_path: null });
          changes.push(existingWs.changeFrom(updatedWs));
        }
      }
    } else if (existingWs) {
      if (existingWs.repoPath !== nextRepoPath) {
        const updatedWs = existingWs.copy();
        updatedWs.replace({ repo_path: nextRepoPath });
        changes.push(existingWs.changeFrom(updatedWs));
      }
    } else {
      changes.push(
        Change.create(ProjectWorkspace.create({ projectId: existing.id, repoPath: nextRepoPath }))
      );
    }

    if (changes.length > 0) {
      store.applyDelta(Delta.fromChanges(changes));
    }

    if (draft.isPrivate && state.hidePrivate) {
      pruneHiddenPrivateUiState(state, reviewSnap ?? undefined);
    }
    if (reviewSnap) {
      if (state.reviewId === id && !state.reviewSessionIds.includes(id)) {
        state.reviewSessionIds = [...state.reviewSessionIds, id];
      }
      advanceReviewAfterMutation(state, reviewSnap);
    }
  }
}

export const detailActions = new DetailActions();
