/**
 * Async procedures for local document open, file picking, and file deletion.
 */
import type { AppViewState } from "../AppViewState";
import { noteActions } from "../actions/notes";
import { triage } from "../facade";
import type { Note } from "../model/Note";
import { TREE_ROOT_ID } from "../model/TaskItem";
import type { LocalDocOpenMode } from "../services/DocsService";

export async function openLocalDoc(
  state: AppViewState,
  uri: string,
  mode: LocalDocOpenMode = "gr"
): Promise<void> {
  try {
    const res = await triage.docs.openLocalDoc(uri, mode);
    if (mode === "gr" && res.opened_via === "vscode-fallback") {
      const why = res.fallback_reason ? ` (${res.fallback_reason})` : "";
      noteActions.setStatusBanner(
        state,
        { kind: "info", message: `Opened in VS Code${why}` },
        4000
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: `Could not open document: ${msg}` },
      6000
    );
  }
}

export async function pickAndAttachLocalDoc(
  state: AppViewState,
  parentId: string
): Promise<Note | null> {
  try {
    const startDir = state.getBoundT3WorkspaceRoot(parentId) ?? undefined;
    const res = await triage.docs.pickLocalFile(startDir);
    if (res.cancelled || !res.uri) return null;
    if (parentId !== TREE_ROOT_ID && !triage.storage.store.getNode(parentId)) {
      noteActions.setStatusBanner(
        state,
        { kind: "info", message: "Target item was deleted — link skipped." },
        4000
      );
      return null;
    }
    return noteActions.addNote(state, parentId, res.uri, "");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    noteActions.setStatusBanner(
      state,
      { kind: "error", message: `File picker failed: ${msg}` },
      6000
    );
    return null;
  }
}

export async function deleteLocalDocFile(state: AppViewState, noteId: string): Promise<void> {
  const note = triage.storage.store.getNote(noteId);
  if (!note || !note.url) return;
  const label = note.fileBasename || note.url;
  await triage.docs.deleteLocalDoc(note.url);
  noteActions.deleteNote(state, noteId);
  noteActions.setStatusBanner(
    state,
    { kind: "info", message: `Permanently deleted ${label}` },
    4000
  );
}
