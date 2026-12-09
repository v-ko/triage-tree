import { makeObservable, observable } from "mobx";
import { ProjectedViewState } from "sivkit/registries/Projection";
import {
  KanbanCard,
  type KanbanCardData,
  KanbanColumn,
  type KanbanColumnData,
  parseLinkedTaskId,
} from "../model/Kanban";

export class KanbanColumnViewState extends ProjectedViewState {
  _data: KanbanColumnData;

  constructor(entity: KanbanColumn) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: KanbanColumn): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get title(): string {
    return this._data.title;
  }
  get rank(): number {
    return this._data.rank;
  }
}

export class KanbanCardViewState extends ProjectedViewState {
  _data: KanbanCardData;

  constructor(entity: KanbanCard) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: KanbanCard): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get columnId(): string {
    return this._data.parent_id;
  }
  get title(): string {
    return this._data.title;
  }
  get notes(): string {
    return this._data.notes;
  }
  get linkedTaskItemId(): string | null {
    return parseLinkedTaskId(this._data.notes);
  }
  get rank(): number {
    return this._data.rank;
  }
}
