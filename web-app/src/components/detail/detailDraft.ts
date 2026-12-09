import type { AppViewState, TreeNodeViewState } from "../../AppViewState";
import type { DetailDraft } from "../../actions/tree";
import { areFolderBackgroundsEqual } from "../../model/Folder";
import { splitNoteTitleAndBody } from "../../model/Note";

export function getWorkspaceRepoCandidates(
  state: AppViewState,
  workspaceId: string | null
): { name: string; path: string }[] {
  if (!workspaceId) return [];
  const proj = state.t3Catalog.projects.find((p) => p.id === workspaceId);
  if (!proj) return [];
  const out: { name: string; path: string }[] = [];
  const seen = new Set<string>();
  const isScratchProject =
    proj.title.trim().toLowerCase() === "no project" ||
    proj.workspace_root.includes("/scratch");
  if (proj.workspace_root && !isScratchProject && !seen.has(proj.workspace_root)) {
    seen.add(proj.workspace_root);
    out.push({ name: proj.title, path: proj.workspace_root });
  }
  for (const tf of proj.tracked_folders ?? []) {
    if (tf.path && !seen.has(tf.path)) {
      seen.add(tf.path);
      out.push({ name: tf.name, path: tf.path });
    }
  }
  return out;
}

export function draftFromItem(item: TreeNodeViewState, state: AppViewState): DetailDraft {
  const isFolder = item.nodeKind === "folder";
  const isPeriodic = isFolder && item.isPeriodicSelf;
  const isProject = isFolder && item.isProject && !isPeriodic;
  const isNote = item.nodeKind === "note";
  const noteUrl = isNote ? item.url : "";
  const title = isNote && noteUrl ? splitNoteTitleAndBody(item.text).title : item.title;
  return {
    title,
    description: item.description,
    url: noteUrl,
    kind: isPeriodic ? "periodic" : isProject ? "project" : item.nodeKind,
    status: item.status,
    done: item.isDone,
    importance: item.importance,
    frozen: item.isFrozenSelf,
    hot: item.isHotSelf,
    leewayUntil: item.leewayUntil,
    period: item.periodSpec,
    periodDays: item.periodDays,
    periodAnchor: item.periodAnchor,
    periodLeeway: item.periodLeeway,
    t3ProjectId: item.t3ProjectId,
    repoPath: isProject ? (state.getProjectWorkspace(item.id)?.repoPath ?? "") : "",
    background: item.background ? { ...item.background } : null,
    isPrivate: item.isPrivateSelf,
    metadata: { ...item.metadata },
  };
}

export function isMetaEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export function isDraftEqual(a: DetailDraft, b: DetailDraft): boolean {
  return (
    a.title === b.title &&
    a.description === b.description &&
    a.url === b.url &&
    a.kind === b.kind &&
    a.status === b.status &&
    a.done === b.done &&
    a.importance === b.importance &&
    a.frozen === b.frozen &&
    a.hot === b.hot &&
    a.leewayUntil === b.leewayUntil &&
    a.period === b.period &&
    a.periodDays === b.periodDays &&
    a.periodAnchor === b.periodAnchor &&
    a.periodLeeway === b.periodLeeway &&
    a.t3ProjectId === b.t3ProjectId &&
    a.repoPath === b.repoPath &&
    areFolderBackgroundsEqual(a.background, b.background) &&
    a.isPrivate === b.isPrivate &&
    isMetaEqual(a.metadata, b.metadata)
  );
}
