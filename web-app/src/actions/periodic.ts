import { Change } from "sivkit/model/Change";
import { Delta } from "sivkit/model/Delta";
import { action } from "sivkit/registries/Action";
import { createId } from "sivkit/util/base";
import { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { AnyTreeNode } from "../TriageStorage";
import { Folder } from "../model/Folder";
import { Note, splitNoteTitleAndBody } from "../model/Note";
import {
  BUFFER_ROOT_ID,
  computePeriodicSchedule,
  type IssueStatus,
  normalizeImportance,
  normalizeLeewaySpec,
  normalizePeriodSpec,
  resolvePeriodicLeeway,
  TaskItem,
  todayIso,
  TREE_ROOT_ID,
} from "../model/TaskItem";

class PeriodicActions {
  @action
  setHostPeriodLeeway(_state: AppViewState, id: string, leewaySpec: string): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing || !(existing instanceof Folder) || !existing.isPeriodic) return;
    const norm = normalizeLeewaySpec(leewaySpec, false);
    const prev = normalizeLeewaySpec(existing.periodLeeway, false);
    if (norm === prev) return;
    existing.replace({ period_leeway: norm || null });
    store.updateOne(existing);
  }

  @action
  setTemplateLeeway(_state: AppViewState, id: string, leewaySpec: string): void {
    const store = triage.storage.store;
    const existing = store.getNode(id);
    if (!existing || existing instanceof Folder) return;
    const norm = normalizeLeewaySpec(leewaySpec, true);
    const prev = normalizeLeewaySpec(
      existing.metadata ? String(existing.metadata["periodic-leeway"] ?? "") : "",
      true
    );
    if (norm === prev && (!norm ? !("periodic-leeway" in (existing.metadata || {})) : true)) {
      return;
    }
    if (existing instanceof TaskItem) {
      const nextMeta = { ...existing.metadata };
      if (norm) nextMeta["periodic-leeway"] = norm;
      else delete nextMeta["periodic-leeway"];
      existing.replace({ metadata: nextMeta });
      store.updateOne(existing);
    } else {
      const nextMeta: Record<string, unknown> = { ...existing.metadata };
      if (norm) nextMeta["periodic-leeway"] = norm;
      else delete nextMeta["periodic-leeway"];
      existing.replace({ metadata: nextMeta, modified_at: new Date().toISOString() });
      store.updateOne(existing);
    }
  }

  @action
  spawnPeriodicOccurrence(
    state: AppViewState,
    hostId: string,
    mode: "current" | "next"
  ): void {
    const store = triage.storage.store;
    const host = store.getFolder(hostId);
    if (!host || !host.isPeriodic) return;

    const norm = normalizePeriodSpec(host.period) || "1w";
    const anchor =
      host.periodAnchor && /^\d{4}-\d{2}-\d{2}$/.test(host.periodAnchor)
        ? host.periodAnchor
        : host.createdAt.slice(0, 10) || todayIso();
    const sched = computePeriodicSchedule(norm, host.periodDays, anchor, todayIso());
    if (!sched) return;
    const occIso = mode === "current" ? sched.current : sched.next;
    const nextOccIso = mode === "current" ? sched.next : sched.following;
    const hostLeeway = resolvePeriodicLeeway(occIso, nextOccIso, host.periodLeeway);

    const changes: Change[] = [];

    // Replace any existing occurrence for (host.id, occIso) atomically while rescuing agents
    const existingMatched: AnyTreeNode[] = [];
    const existingMatchedIds = new Set<string>();
    for (const ent of Array.from(store.find({}))) {
      if (!(ent instanceof TaskItem || ent instanceof Folder)) continue;
      if (ent.id === host.id) continue;
      if ((ent.metadata["periodic-host"] || "").trim() !== host.id) continue;
      const entOcc =
        (ent.metadata["periodic-occ"] || "").trim() ||
        (ent instanceof TaskItem ? ent.leewayUntil || "" : "");
      if (entOcc !== occIso) continue;
      existingMatched.push(ent);
      existingMatchedIds.add(ent.id);
    }
    const existingRoots = existingMatched.filter((n) => !existingMatchedIds.has(n.parentId));
    const removedIds = new Set<string>();
    if (existingRoots.length > 0) {
      const toRemove: AnyTreeNode[] = [];
      const collectRemove = (node: AnyTreeNode) => {
        if (removedIds.has(node.id)) return;
        removedIds.add(node.id);
        for (const child of store.treeChildrenOf(node.id)) {
          collectRemove(child);
        }
        toRemove.push(node);
      };
      for (const root of existingRoots) collectRemove(root);

      const rescueRankByParent = new Map<string, number>();
      for (const root of existingRoots) {
        const rescueParent =
          store.findEnclosingFolderId(root.parentId, removedIds) ?? BUFFER_ROOT_ID;
        if (!rescueRankByParent.has(rescueParent)) {
          const existingAg = store.agentsOf(rescueParent);
          rescueRankByParent.set(
            rescueParent,
            existingAg.length > 0 ? existingAg[0].rank / 2 : 1
          );
        }
      }
      for (const node of toRemove) {
        const rescueParent =
          store.findEnclosingFolderId(node.parentId, removedIds) ?? BUFFER_ROOT_ID;
        let rescueRank = rescueRankByParent.get(rescueParent);
        if (rescueRank === undefined) {
          const existingAg = store.agentsOf(rescueParent);
          rescueRank = existingAg.length > 0 ? existingAg[0].rank / 2 : 1;
        }
        for (const agent of store.agentsOf(node.id)) {
          const nextAgent = agent.copy();
          nextAgent.replace({
            parent_id: rescueParent,
            pending_dispatch: false,
            rank: rescueRank,
          });
          changes.push(agent.changeFrom(nextAgent));
          rescueRank = rescueRank / 2;
        }
        rescueRankByParent.set(rescueParent, rescueRank);
      }

      for (const entity of Array.from(store.find({}))) {
        if (removedIds.has(entity.id)) continue;
        if (!(entity instanceof TaskItem || entity instanceof Folder)) continue;
        const deps = entity.dependsOn;
        if (!deps.some((d) => removedIds.has(d))) continue;
        const nextEnt = entity.copy();
        nextEnt.replace({ depends_on: deps.filter((d) => !removedIds.has(d)) });
        changes.push(entity.changeFrom(nextEnt));
      }

      for (const node of toRemove) {
        changes.push(Change.delete(node));
      }
    }

    const directChildren = store.treeChildrenOf(host.id).filter((k) => !k.archivedAt);
    const templateRoots = directChildren.filter((k) => !(k instanceof Note && Boolean(k.url)));
    const hostAttachments = directChildren.filter(
      (k): k is Note => k instanceof Note && Boolean(k.url)
    );

    const countNeeded = Math.max(1, templateRoots.length);
    const siblings = store
      .treeChildrenOf(host.parentId)
      .filter(
        (s) =>
          s.id !== host.id &&
          !removedIds.has(s.id) &&
          !(s instanceof Note && Boolean(s.url))
      );
    let nextSibRank: number | null = null;
    for (const s of siblings) {
      if (s.rank > host.rank && (nextSibRank === null || s.rank < nextSibRank)) {
        nextSibRank = s.rank;
      }
    }
    const topRanks: number[] = [];
    if (nextSibRank !== null) {
      const step = (nextSibRank - host.rank) / (countNeeded + 1);
      for (let i = 0; i < countNeeded; i++) topRanks.push(host.rank + step * (i + 1));
    } else {
      for (let i = 0; i < countNeeded; i++) topRanks.push(host.rank + (i + 1));
    }

    const nowIso = new Date().toISOString();

    if (templateRoots.length === 0) {
      const baseTitle = host.title.trim() || "Untitled";
      const bareMeta: Record<string, string> = {
        "periodic-host": host.id,
        "periodic-occ": occIso,
      };
      if (normalizeLeewaySpec(host.periodLeeway, false) === "none") {
        bareMeta["leeway-override"] = "none";
      }
      const spawned = TaskItem.create(host.parentId, `${baseTitle} (${occIso})`, topRanks[0], {
        description: host.description,
        status: "ready",
        importance: host.importance,
        frozen: false,
        leeway_until: hostLeeway.leewayUntil,
        leeway_since: hostLeeway.leewaySince,
        private: host.isPrivate,
        created_at: nowIso,
        metadata: bareMeta,
      });
      changes.push(Change.create(spawned));
      for (const att of hostAttachments) {
        const attCopy = Note.create({
          parentId: spawned.id,
          text: att.text,
          url: att.url,
          style: att.style,
          metadata: att.metadata,
          rank: att.rank,
          created_at: nowIso,
          private: att.isPrivate,
        });
        changes.push(Change.create(attCopy));
      }
    } else {
      const templateNodes: Array<{ node: AnyTreeNode; isRoot: boolean }> = [];
      const idMap = new Map<string, string>();
      const visited = new Set<string>();

      const collect = (node: AnyTreeNode, isRoot: boolean) => {
        if (visited.has(node.id)) return;
        visited.add(node.id);
        idMap.set(node.id, createId());
        templateNodes.push({ node, isRoot });
        for (const kid of store.treeChildrenOf(node.id)) {
          if (!kid.archivedAt) collect(kid, false);
        }
      };
      for (const rootTpl of templateRoots) collect(rootTpl, true);

      let rankIdx = 0;
      for (const { node: tpl, isRoot } of templateNodes) {
        const newId = idMap.get(tpl.id)!;
        const newParent = isRoot ? host.parentId : idMap.get(tpl.parentId)!;
        const newRank = isRoot ? topRanks[rankIdx++] : tpl.rank;

        if (tpl instanceof Folder) {
          const title = isRoot ? `${tpl.title.trim() || "Untitled"} (${occIso})` : tpl.title;
          const folderImp =
            isRoot && host.importance !== null
              ? normalizeImportance((tpl.importance ?? 1) * host.importance)
              : tpl.importance;
          const cloned = Folder.create({
            id: newId,
            parentId: newParent,
            title,
            rank: newRank,
            createdAt: nowIso,
            description: tpl.description,
            isProject: tpl.isProject,
            isPeriodic: false,
            done: false,
            importance: folderImp,
            frozen: false,
            leewayUntil: null,
            leewaySince: null,
            dependsOn: tpl.dependsOn.map((d) => idMap.get(d) ?? d),
            t3ProjectId: tpl.t3ProjectId,
            background: tpl.isProject && tpl.background ? { ...tpl.background } : null,
            isPrivate: tpl.isPrivate || host.isPrivate,
            metadata: { ...tpl.metadata, "periodic-host": host.id, "periodic-occ": occIso },
          });
          changes.push(Change.create(cloned));
        } else if (tpl instanceof TaskItem) {
          const title = isRoot ? `${tpl.title.trim() || "Untitled"} (${occIso})` : tpl.title;
          const status: IssueStatus =
            tpl.status && tpl.status !== "done" && tpl.status !== "rejected"
              ? tpl.status
              : "ready";
          const imp =
            isRoot && host.importance !== null
              ? normalizeImportance((tpl.importance ?? 1) * host.importance)
              : tpl.importance;
          const nextMeta = { ...tpl.metadata };
          const rawChildLeeway = (nextMeta["periodic-leeway"] || "").trim();
          const normChildLeeway = normalizeLeewaySpec(rawChildLeeway, true);
          delete nextMeta["periodic-leeway"];
          nextMeta["periodic-host"] = host.id;
          nextMeta["periodic-occ"] = occIso;
          const effLeewaySpec = normChildLeeway || host.periodLeeway;
          const itemLeeway = resolvePeriodicLeeway(occIso, nextOccIso, effLeewaySpec);
          if (effLeewaySpec === "none") {
            nextMeta["leeway-override"] = "none";
          } else {
            delete nextMeta["leeway-override"];
          }
          const cloned = TaskItem.create(newParent, title, newRank, {
            id: newId,
            created_at: nowIso,
            description: tpl.description,
            status,
            importance: imp,
            tomatoes: 0,
            frozen: false,
            leeway_until: itemLeeway.leewayUntil,
            leeway_since: itemLeeway.leewaySince,
            depends_on: tpl.dependsOn.map((d) => idMap.get(d) ?? d),
            human_assignee: tpl.humanAssignee,
            last_assignee_name: null,
            private: tpl.isPrivate || host.isPrivate,
            metadata: nextMeta,
          });
          changes.push(Change.create(cloned));
        } else if (!tpl.url) {
          const { title: rawTitle, body } = splitNoteTitleAndBody(tpl.text);
          const baseTitle = rawTitle.trim() || "Untitled";
          const title = isRoot ? `${baseTitle} (${occIso})` : baseTitle;
          const strMeta: Record<string, string> = {};
          for (const [k, v] of Object.entries(tpl.metadata)) {
            if (v !== undefined && v !== null) strMeta[k] = String(v);
          }
          const rawChildLeeway = (strMeta["periodic-leeway"] || "").trim();
          const normChildLeeway = normalizeLeewaySpec(rawChildLeeway, true);
          delete strMeta["periodic-leeway"];
          strMeta["periodic-host"] = host.id;
          strMeta["periodic-occ"] = occIso;
          const effLeewaySpec = normChildLeeway || host.periodLeeway;
          const noteLeeway = resolvePeriodicLeeway(occIso, nextOccIso, effLeewaySpec);
          if (effLeewaySpec === "none") {
            strMeta["leeway-override"] = "none";
          } else {
            delete strMeta["leeway-override"];
          }
          const cloned = TaskItem.create(newParent, title, newRank, {
            id: newId,
            created_at: nowIso,
            description: body,
            status: "ready",
            importance: isRoot ? host.importance : null,
            tomatoes: 0,
            frozen: false,
            leeway_until: noteLeeway.leewayUntil,
            leeway_since: noteLeeway.leewaySince,
            depends_on: [],
            human_assignee: null,
            last_assignee_name: null,
            private: tpl.isPrivate || host.isPrivate,
            metadata: strMeta,
          });
          changes.push(Change.create(cloned));
        } else {
          const cloned = Note.create({
            id: newId,
            parentId: newParent,
            text: tpl.text,
            url: tpl.url || undefined,
            style: tpl.style,
            metadata: tpl.metadata,
            rank: newRank,
            created_at: nowIso,
            private: tpl.isPrivate || host.isPrivate,
          });
          changes.push(Change.create(cloned));
        }
      }
    }

    store.applyDelta(Delta.fromChanges(changes));
    if (host.parentId && host.parentId !== TREE_ROOT_ID) {
      state.collapsedIds.delete(host.parentId);
    }
  }
}

export const periodicActions = new PeriodicActions();
