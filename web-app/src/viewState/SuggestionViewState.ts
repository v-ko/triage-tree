import { makeObservable, observable } from "mobx";
import type { DeltaData } from "sivkit/model/Delta";
import { ProjectedViewState } from "sivkit/registries/Projection";
import { parseDeltaData, Suggestion, type SuggestionData } from "../model/Suggestion";

export class SuggestionViewState extends ProjectedViewState {
  _data: SuggestionData;

  constructor(entity: Suggestion) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: Suggestion): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get delta(): DeltaData {
    return parseDeltaData(this._data.delta_json);
  }
  get note(): string {
    return this._data.note;
  }
  get rank(): number {
    return this._data.rank;
  }
  get createdAt(): string {
    return this._data.created_at;
  }
}
