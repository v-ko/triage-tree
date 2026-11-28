import { InMemoryStore } from "sivkit/storage/domain-store/InMemoryStore";
import { Origin } from "sivkit/storage/domain-store/Origin";
import { WebSocketSyncedStore } from "sivkit/storage/sync/WebSocketSyncedStore";
import { Delta } from "sivkit/model/Delta";
import { action, registerRootActionChangesHandler } from "sivkit/registries/Action";
import { Projector, registerProjection } from "sivkit/registries/Projection";
import { getLogger } from "sivkit/logging";
import { formatDependsOn, parseDependsOn, TaskItem } from "./model/TaskItem";

const log = getLogger("TriageStorage");

export class TriageStore extends InMemoryStore {
  childrenOf(parentId: string): TaskItem[] {
    const raw = Array.from(this.find({ parentId })).filter(
      (e): e is TaskItem => e instanceof TaskItem
    );
    return TaskItem.sortByRank(raw);
  }

  getItem(id: string): TaskItem | undefined {
    const found = this.findOne({ id });
    return found instanceof TaskItem ? found : undefined;
  }

  isDescendant(ancestorId: string, candidateId: string): boolean {
    let cur = this.getItem(candidateId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.parentId === ancestorId) return true;
      cur = this.getItem(cur.parentId);
    }
    return false;
  }

  wouldCreateDepCycle(itemId: string, depId: string): boolean {
    if (itemId === depId) return true;
    const visited = new Set<string>();
    const stack = [depId];
    while (stack.length > 0) {
      const curId = stack.pop()!;
      if (curId === itemId) return true;
      if (visited.has(curId)) continue;
      visited.add(curId);
      const cur = this.getItem(curId);
      if (!cur) continue;
      for (const nextId of parseDependsOn(cur.metadata)) {
        stack.push(nextId);
      }
    }
    return false;
  }

  isBlocked(itemId: string): boolean {
    const item = this.getItem(itemId);
    if (!item) return false;
    for (const depId of parseDependsOn(item.metadata)) {
      const dep = this.getItem(depId);
      if (dep && dep.metadata.status !== "done") return true;
    }
    return false;
  }

  removeSubtree(id: string): void {
    const removedIds = new Set<string>();
    const collect = (nodeId: string) => {
      const item = this.getItem(nodeId);
      if (!item) return;
      for (const child of this.childrenOf(nodeId)) {
        collect(child.id);
      }
      removedIds.add(item.id);
      this.removeOne(item);
    };
    collect(id);
    if (removedIds.size === 0) return;

    // Clean up any depends-on references pointing to removed items
    for (const entity of Array.from(this.find({}))) {
      if (!(entity instanceof TaskItem)) continue;
      const deps = parseDependsOn(entity.metadata);
      if (!deps.some((d) => removedIds.has(d))) continue;
      const nextDeps = deps.filter((d) => !removedIds.has(d));
      const nextMeta = { ...entity.metadata };
      if (nextDeps.length) {
        nextMeta["depends-on"] = formatDependsOn(nextDeps);
      } else {
        delete nextMeta["depends-on"];
      }
      entity.replace({ metadata: nextMeta });
      this.updateOne(entity);
    }
  }
}

export class TriageStorage {
  store = new TriageStore();
  private _syncService: WebSocketSyncedStore;
  private readonly _revertOrigin = new Origin("revert");

  constructor(wsUrl: string, project: Projector<TriageStore>) {
    this._syncService = new WebSocketSyncedStore({ role: "receiver", url: wsUrl });
    this._syncService.setStore(this.store);
    registerProjection(this.store, project);
    registerRootActionChangesHandler(this.store, (_rootAction, changes) => {
      const local = new Delta({});
      for (const change of changes) {
        if (change.origin !== this._syncService.origin && change.origin !== this._revertOrigin) {
          local.mergeWithPriority(change.delta.copy());
        }
      }
      if (!local.isEmpty()) this._push(local);
    });
  }

  initialize(): Promise<void> {
    return this._syncService.initialize();
  }

  private _push(delta: Delta): void {
    this._syncService.pushDelta(delta).catch((err) => {
      log.error("Pushing changes failed, reverting", err);
      this._revert(delta);
    });
  }

  @action({ issuer: "service" })
  private _revert(delta: Delta): void {
    this.store.applyDelta(delta.reversed(), this._revertOrigin, true);
  }
}
