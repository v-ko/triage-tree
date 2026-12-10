import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";

export interface CommentData extends EntityData {
  id: string;
  parent_id: string;
  body: string;
  author: string;
  created_at: string;
  modified_at: string;
}

@entityType("Comment")
export class Comment extends Entity<CommentData> {
  static create(opts: {
    id?: string;
    parentId: string;
    body: string;
    author?: string;
    createdAt?: string;
  }): Comment {
    const now = opts.createdAt ?? new Date().toISOString();
    return new Comment({
      id: opts.id ?? createId(),
      parent_id: opts.parentId,
      body: opts.body,
      author: (opts.author ?? "").trim(),
      created_at: now,
      modified_at: now,
    });
  }

  get body(): string {
    return this._data.body || "";
  }

  get author(): string {
    return this._data.author || "";
  }

  get createdAt(): string {
    return this._data.created_at || "";
  }

  get modifiedAt(): string {
    return this._data.modified_at || "";
  }
}
