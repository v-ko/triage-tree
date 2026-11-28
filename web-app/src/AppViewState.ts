import { computed, makeObservable, observable, ObservableMap } from "mobx";
import { ProjectedViewState } from "sivkit/registries/Projection";
import {
  BUFFER_ROOT_ID,
  isActiveMeta,
  isActiveRipenedMeta,
  isFrozenMeta,
  isFrozenRipenedMeta,
  isPrivateMeta,
  isReviewableItem,
  ItemMetadata,
  parseDependsOn,
  TaskItem,
  TaskItemData,
  TREE_ROOT_ID,
} from "./model/TaskItem";

export interface VisibleTreeRow {
  item: TaskItemViewState;
  depth: number;
  effFrozen: boolean;
  effPrivate: boolean;
  isBlocked: boolean;
  blockerCount: number;
  dependantCount: number;
  hasChildren: boolean;
  isCollapsed: boolean;
  reviewable: boolean;
}

export interface LinkingDepState {
  itemId: string;
  mode: "depends-on" | "blocks";
}

export class TaskItemViewState extends ProjectedViewState {
  _data: TaskItemData;

  constructor(entity: TaskItem) {
    super();
    this._data = entity.data();
    makeObservable(this, {
      _data: observable,
    });
  }

  update(entity: TaskItem): void {
    this._data = entity.data();
  }

  get id(): string {
    return this._data.id;
  }
  get parentId(): string {
    return this._data.parent_id;
  }
  get title(): string {
    return this._data.title;
  }
  get notes(): string {
    return this._data.notes;
  }
  get rank(): number {
    return this._data.rank;
  }
  get collapsed(): boolean {
    return this._data.collapsed;
  }
  get metadata(): ItemMetadata {
    return this._data.metadata || {};
  }
  get isFrozenSelf(): boolean {
    return isFrozenMeta(this._data.metadata);
  }
  get isFrozenRipened(): boolean {
    return isFrozenRipenedMeta(this._data.metadata);
  }
  get isActiveSelf(): boolean {
    return isActiveMeta(this._data.metadata);
  }
  get isActiveRipened(): boolean {
    return isActiveRipenedMeta(this._data.metadata);
  }
  get isDone(): boolean {
    return this._data.metadata?.status === "done";
  }
  get isPrivateSelf(): boolean {
    return isPrivateMeta(this._data.metadata);
  }
  get dependsOnIds(): string[] {
    return parseDependsOn(this._data.metadata);
  }
}

function loadInitialHidePrivate(): boolean {
  try {
    return window.localStorage.getItem("triage-tree:hidePrivate") === "true";
  } catch {
    return false;
  }
}

export class AppViewState {
  connected: boolean = false;
  itemsById: ObservableMap<string, TaskItemViewState> = observable.map();

  selectedId: string | null = null;
  selectedIds: Set<string> = new Set();
  rangeAnchorId: string | null = null;
  editingId: string | null = null;

  reviewMode: boolean = false;
  reviewId: string | null = null;
  hidePrivate: boolean = loadInitialHidePrivate();

  bufferCollapsed: boolean = false;
  bufferWidth: number = 340;
  detailId: string | null = null;

  linkingDep: LinkingDepState | null = null;
  hoveredDepId: string | null = null;

  constructor() {
    makeObservable(this, {
      connected: observable,
      itemsById: observable,
      selectedId: observable,
      selectedIds: observable,
      rangeAnchorId: observable,
      editingId: observable,
      reviewMode: observable,
      reviewId: observable,
      hidePrivate: observable,
      bufferCollapsed: observable,
      bufferWidth: observable,
      detailId: observable,
      linkingDep: observable,
      hoveredDepId: observable,
      childrenByParentId: computed,
      dependantsById: computed,
      visibleTreeRows: computed,
      bufferItems: computed,
      reviewableRows: computed,
      detailItem: computed,
      focalItemId: computed,
    });
  }

  get childrenByParentId(): Map<string, TaskItemViewState[]> {
    const map = new Map<string, TaskItemViewState[]>();
    for (const item of this.itemsById.values()) {
      let bucket = map.get(item.parentId);
      if (!bucket) {
        bucket = [];
        map.set(item.parentId, bucket);
      }
      bucket.push(item);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, TaskItem.sortByRank(list));
    }
    return map;
  }

  get dependantsById(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const item of this.itemsById.values()) {
      for (const depId of item.dependsOnIds) {
        if (!this.itemsById.has(depId)) continue;
        let bucket = map.get(depId);
        if (!bucket) {
          bucket = [];
          map.set(depId, bucket);
        }
        bucket.push(item.id);
      }
    }
    return map;
  }

  getDependsOnIds(itemId: string): string[] {
    const item = this.itemsById.get(itemId);
    if (!item) return [];
    return item.dependsOnIds.filter((id) => this.itemsById.has(id));
  }

  getOpenBlockerIds(itemId: string): string[] {
    return this.getDependsOnIds(itemId).filter((id) => {
      const dep = this.itemsById.get(id);
      return Boolean(dep && !dep.isDone);
    });
  }

  getDependantIds(itemId: string): string[] {
    return this.dependantsById.get(itemId) || [];
  }

  isEffectivelyPrivate(itemId: string): boolean {
    let cur = this.itemsById.get(itemId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isPrivateSelf) return true;
      cur = this.itemsById.get(cur.parentId);
    }
    return false;
  }

  get bufferItems(): TaskItemViewState[] {
    const items = this.childrenByParentId.get(BUFFER_ROOT_ID) || [];
    return this.hidePrivate ? items.filter((item) => !item.isPrivateSelf) : items;
  }

  get visibleTreeRows(): VisibleTreeRow[] {
    const byParent = this.childrenByParentId;
    const dependants = this.dependantsById;
    const rows: VisibleTreeRow[] = [];
    const visited = new Set<string>();

    const walk = (parentId: string, depth: number, ancFrozen: boolean, ancPrivate: boolean) => {
      const children = byParent.get(parentId) || [];
      for (const item of children) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        const effPrivate = ancPrivate || item.isPrivateSelf;
        if (this.hidePrivate && effPrivate) continue;
        const effFrozen = ancFrozen || item.isFrozenSelf;
        const openBlockers = item.dependsOnIds.filter((depId) => {
          const dep = this.itemsById.get(depId);
          return Boolean(dep && !dep.isDone);
        });
        const blockerCount = openBlockers.length;
        const isBlocked = blockerCount > 0;
        const dependantCount = (dependants.get(item.id) || []).length;
        const kids = byParent.get(item.id) || [];
        const visibleKids = this.hidePrivate ? kids.filter((k) => !k.isPrivateSelf) : kids;
        const hasChildren = visibleKids.length > 0;
        const isCollapsed = item.collapsed;
        const reviewable = isReviewableItem(item.metadata, effFrozen, isBlocked);
        rows.push({
          item,
          depth,
          effFrozen,
          effPrivate,
          isBlocked,
          blockerCount,
          dependantCount,
          hasChildren,
          isCollapsed,
          reviewable,
        });
        if (hasChildren && !isCollapsed) {
          walk(item.id, depth + 1, effFrozen, effPrivate);
        }
      }
    };

    walk(TREE_ROOT_ID, 0, false, false);
    return rows;
  }

  get reviewableRows(): VisibleTreeRow[] {
    return this.visibleTreeRows.filter((r) => r.reviewable);
  }

  get detailItem(): TaskItemViewState | null {
    if (!this.detailId) return null;
    if (this.hidePrivate && this.isEffectivelyPrivate(this.detailId)) return null;
    return this.itemsById.get(this.detailId) || null;
  }

  get focalItemId(): string | null {
    if (this.linkingDep && this.itemsById.has(this.linkingDep.itemId)) {
      return this.linkingDep.itemId;
    }
    if (this.reviewMode && this.reviewId && this.itemsById.has(this.reviewId)) {
      return this.reviewId;
    }
    if (this.selectedId && this.itemsById.has(this.selectedId)) {
      return this.selectedId;
    }
    if (this.detailId && this.itemsById.has(this.detailId)) {
      return this.detailId;
    }
    return null;
  }
}
