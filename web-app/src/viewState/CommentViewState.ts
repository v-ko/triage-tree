import { makeObservable, observable } from "mobx";
import { ProjectedViewState } from "sivkit/registries/Projection";
import { Comment, type CommentData } from "../model/Comment";

export class CommentViewState extends ProjectedViewState {
  _data: CommentData;

  constructor(entity: Comment) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: Comment): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }

  get parentId(): string {
    return this._data.parent_id;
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

  get isEdited(): boolean {
    return Boolean(this.modifiedAt && this.createdAt && this.modifiedAt !== this.createdAt);
  }
}
