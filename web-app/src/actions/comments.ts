import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { Comment } from "../model/Comment";

class CommentActions {
  @action
  addComment(
    state: AppViewState,
    parentId: string,
    body: string,
    author?: string
  ): Comment | null {
    if (!body.trim() || !parentId) return null;
    const store = triage.storage.store;
    if (!store.getNode(parentId)) return null;
    const comment = Comment.create({
      parentId,
      body,
      author: (author ?? state.selfName ?? "").trim(),
    });
    store.insertOne(comment);
    return comment;
  }

  @action
  updateComment(_state: AppViewState, commentId: string, body: string): void {
    if (!body.trim()) return;
    const store = triage.storage.store;
    const existing = store.getComment(commentId);
    if (!existing) return;
    if (existing.body === body) return;
    existing.replace({
      body,
      modified_at: new Date().toISOString(),
    });
    store.updateOne(existing);
  }

  @action
  deleteComment(_state: AppViewState, commentId: string): void {
    const store = triage.storage.store;
    const existing = store.getComment(commentId);
    if (!existing) return;
    store.removeOne(existing);
  }
}

export const commentActions = new CommentActions();
