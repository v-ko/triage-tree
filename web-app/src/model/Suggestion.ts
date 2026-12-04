import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import { Change } from "sivkit/model/Change";
import { DeltaData } from "sivkit/model/Delta";
import { createId } from "sivkit/util/base";
import { fileBasenameFromUri } from "./Note";
import { BUFFER_ROOT_ID, TREE_ROOT_ID } from "./TaskItem";

export const SUGGESTIONS_ROOT_ID = "__suggestions_root__";

export interface SuggestionData extends EntityData {
  id: string;
  parent_id: string;
  delta_json: string;
  note: string;
  rank: number;
  created_at: string;
}

export function parseDeltaData(raw: string | undefined): DeltaData {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as DeltaData)
      : {};
  } catch {
    return {};
  }
}

export type EntityKind = "issue" | "chat" | "note";

export interface ExistingEntityMeta {
  parentId: string;
  title: string;
  isNote: boolean;
  entityKind: EntityKind;
}

export interface CreatedEntitySummary {
  id: string;
  parentId: string;
  title: string;
  notes: string;
  entityKind: EntityKind;
  isFrozen: boolean;
  isProject: boolean;
}

export interface MovedEntitySummary {
  id: string;
  fromParentId: string;
  parentId: string;
  title: string;
  notes: string;
  entityKind: EntityKind;
  isFrozen: boolean;
  promoted: boolean;
}

export interface ProposedTreeTarget {
  parentId: string;
  rank: number;
  itemIds: string[];
  titles: string[];
  kind: "insert" | "move" | "update" | "delete";
}

export interface TreeDeltaInspection {
  targets: ProposedTreeTarget[];
  created: CreatedEntitySummary[];
  moved: MovedEntitySummary[];
  createdTitles: string[];
  movedTitles: string[];
  updatedIds: string[];
  updatedTitles: string[];
  deletedIds: string[];
  deletedTitles: string[];
  /** Existing buffer Note/TaskItem IDs consumed (moved or deleted+promoted) by this delta. */
  bufferSourceIds: string[];
  /** If this suggestion purely moves or promotes one single buffer entity, its ID (for inline rendering). */
  inlineBufferEntityId: string | null;
  problems: string[];
}

function extractTitleFromPayload(fwd: Record<string, unknown>): string {
  if (typeof fwd.title === "string" && fwd.title.trim()) return fwd.title.trim();
  if (typeof fwd.name === "string" && fwd.name.trim()) return fwd.name.trim();
  const content = fwd.content as Record<string, unknown> | undefined;
  if (content && typeof content === "object") {
    if (typeof content.url === "string" && content.url.trim()) {
      const fileName = fileBasenameFromUri(content.url);
      if (fileName) return fileName;
    }
    if (typeof content.text === "string" && content.text.trim()) return content.text.trim();
    if (typeof content.url === "string" && content.url.trim()) {
      return content.url.trim();
    }
  }
  if (typeof fwd.uri === "string" && fwd.uri.trim()) return fwd.uri.trim();
  return "Untitled";
}

function inferCreatedEntityKind(fwd: Record<string, unknown>): EntityKind {
  if (fwd.type_name === "T3Thread" || fwd.type_name === "Agent") return "chat";
  if (fwd.type_name !== "Note") return "issue";
  const content = fwd.content as Record<string, unknown> | undefined;
  const url = typeof content?.url === "string" ? content.url : "";
  if (/^t3-thread:|^t3:\/\/thread\/|app\.t3\.codes\/threads\//i.test(url)) return "chat";
  return "note";
}

/**
 * Inspect a raw SivKit DeltaData targeting TaskItems / Notes to discover
 * tree insertion/move/update/delete targets and detect broken preconditions.
 */
export function inspectSuggestionDelta(
  delta: DeltaData,
  existingMeta: (id: string) => ExistingEntityMeta | undefined
): TreeDeltaInspection {
  const createdById = new Map<
    string,
    CreatedEntitySummary & { rank: number; isNote: boolean }
  >();
  const movedItems: Array<MovedEntitySummary & { rank: number }> = [];
  const inPlaceUpdates: Array<{ id: string; parentId: string; title: string }> = [];
  const deletedItems: Array<{ id: string; parentId: string; title: string }> = [];
  const bufferSourceIds: string[] = [];
  const problems: string[] = [];

  for (const [, cdata] of Object.entries(delta || {})) {
    const change = new Change(cdata);
    if (change.isCreate()) {
      const fwd = change.forwardComponent as Record<string, unknown>;
      const id = String(fwd.id ?? change.entityId);
      const parentId = String(fwd.parent_id ?? TREE_ROOT_ID);
      const rank = typeof fwd.rank === "number" ? fwd.rank : 1;
      const title = extractTitleFromPayload(fwd);
      const notes =
        typeof fwd.description === "string"
          ? fwd.description
          : typeof fwd.notes === "string"
            ? fwd.notes
            : "";
      const isNote = fwd.type_name === "Note";
      const entityKind = inferCreatedEntityKind(fwd);
      const meta = (fwd.metadata as Record<string, unknown> | undefined) || {};
      const isFrozen =
        fwd.frozen === true || meta.frozen === "true" || meta.frozen === true;
      const isFolder =
        fwd.type_name === "Folder" ||
        fwd.type_name === "Project" ||
        meta.kind === "folder" ||
        meta.kind === "project";
      if (existingMeta(id)) {
        problems.push(`Item "${title}" (${id}) already exists.`);
      }
      createdById.set(id, {
        id,
        parentId,
        rank,
        title,
        notes,
        isNote,
        entityKind,
        isFrozen,
        isProject: isFolder,
      });
    } else if (change.isUpdate()) {
      const meta = existingMeta(change.entityId);
      if (!meta) {
        problems.push(`Target ${change.entityId} no longer exists.`);
      } else {
        const fwd = change.forwardComponent as Record<string, unknown>;
        const nextParent = typeof fwd.parent_id === "string" ? fwd.parent_id : undefined;
        const extracted = extractTitleFromPayload(fwd);
        const nextTitle = extracted !== "Untitled" ? extracted : meta.title;
        const nextRank = typeof fwd.rank === "number" ? fwd.rank : 1;
        const nextKind =
          typeof fwd.type_name === "string" ? inferCreatedEntityKind(fwd) : meta.entityKind;
        const promoted = meta.isNote && nextKind === "issue";
        const nextNotes =
          typeof fwd.description === "string"
            ? fwd.description
            : typeof fwd.notes === "string"
              ? fwd.notes
              : "";
        const fwdMeta = (fwd.metadata as Record<string, unknown> | undefined) || {};
        const nextFrozen =
          fwd.frozen === true || fwdMeta.frozen === "true" || fwdMeta.frozen === true;
        if (nextParent && nextParent !== meta.parentId) {
          movedItems.push({
            id: change.entityId,
            fromParentId: meta.parentId,
            parentId: nextParent,
            rank: nextRank,
            title: nextTitle,
            notes: nextNotes,
            entityKind: nextKind,
            isFrozen: nextFrozen,
            promoted,
          });
          if (meta.parentId === BUFFER_ROOT_ID) {
            bufferSourceIds.push(change.entityId);
          }
        } else {
          inPlaceUpdates.push({
            id: change.entityId,
            parentId: meta.parentId,
            title: nextTitle,
          });
        }
      }
    } else if (change.isDelete()) {
      const meta = existingMeta(change.entityId);
      if (!meta) {
        problems.push(`Item to delete (${change.entityId}) no longer exists.`);
      } else {
        deletedItems.push({
          id: change.entityId,
          parentId: meta.parentId,
          title: meta.title,
        });
        if (meta.parentId === BUFFER_ROOT_ID) {
          bufferSourceIds.push(change.entityId);
        }
      }
    }
  }

  const isValidParent = (parentId: string): boolean => {
    if (parentId === TREE_ROOT_ID || parentId === BUFFER_ROOT_ID) return true;
    const created = createdById.get(parentId);
    if (created) return created.entityKind !== "chat";
    const existing = existingMeta(parentId);
    return Boolean(existing && existing.entityKind !== "chat");
  };

  const hasBufferDeletion = deletedItems.some((d) => d.parentId === BUFFER_ROOT_ID);

  // 1. Root-most created items (whose parent is NOT another item created in the same delta)
  const insertTargetMap = new Map<string, ProposedTreeTarget>();
  for (const item of createdById.values()) {
    if (createdById.has(item.parentId)) continue;
    if (!isValidParent(item.parentId)) {
      problems.push(`Target parent node (${item.parentId}) was deleted or moved.`);
      continue;
    }
    if (item.parentId === BUFFER_ROOT_ID) continue;
    const kind: "insert" | "move" = hasBufferDeletion ? "move" : "insert";
    const existing = insertTargetMap.get(item.parentId);
    if (existing) {
      existing.itemIds.push(item.id);
      existing.titles.push(item.title);
      existing.rank = Math.min(existing.rank, item.rank);
    } else {
      insertTargetMap.set(item.parentId, {
        parentId: item.parentId,
        rank: item.rank,
        itemIds: [item.id],
        titles: [item.title],
        kind,
      });
    }
  }

  // 2. Moves / reparents targeting the tree
  const moveTargetMap = new Map<string, ProposedTreeTarget>();
  for (const item of movedItems) {
    if (!isValidParent(item.parentId)) {
      problems.push(`Target parent node (${item.parentId}) was deleted or moved.`);
      continue;
    }
    if (createdById.has(item.parentId)) continue;
    if (item.parentId === BUFFER_ROOT_ID) continue;
    const existing = moveTargetMap.get(item.parentId);
    if (existing) {
      existing.itemIds.push(item.id);
      existing.titles.push(item.title);
      existing.rank = Math.min(existing.rank, item.rank);
    } else {
      moveTargetMap.set(item.parentId, {
        parentId: item.parentId,
        rank: item.rank,
        itemIds: [item.id],
        titles: [item.title],
        kind: "move",
      });
    }
  }

  const targets: ProposedTreeTarget[] = [
    ...insertTargetMap.values(),
    ...moveTargetMap.values(),
  ];

  // 3. In-place tree updates
  for (const u of inPlaceUpdates) {
    if (u.parentId === BUFFER_ROOT_ID) continue;
    targets.push({
      parentId: u.parentId,
      rank: 0,
      itemIds: [u.id],
      titles: [u.title],
      kind: "update",
    });
  }

  // 4. Tree deletions (skip buffer deletions since buffer cards live in BufferPane)
  for (const d of deletedItems) {
    if (d.parentId === BUFFER_ROOT_ID) continue;
    targets.push({
      parentId: d.parentId,
      rank: 0,
      itemIds: [d.id],
      titles: [d.title],
      kind: "delete",
    });
  }

  const createdList: CreatedEntitySummary[] = Array.from(createdById.values()).map(
    ({ id, parentId, title, notes, entityKind, isFrozen, isProject }) => ({
      id,
      parentId,
      title,
      notes,
      entityKind,
      isFrozen,
      isProject,
    })
  );
  const movedList: MovedEntitySummary[] = movedItems.map(
    ({ id, fromParentId, parentId, title, notes, entityKind, isFrozen, promoted }) => ({
      id,
      fromParentId,
      parentId,
      title,
      notes,
      entityKind,
      isFrozen,
      promoted,
    })
  );

  // Determine whether this suggestion can render cleanly inline on a single buffer entity
  let inlineBufferEntityId: string | null = null;
  if (bufferSourceIds.length === 1 && inPlaceUpdates.length === 0) {
    const isPureMove =
      movedItems.length === 1 &&
      movedItems[0].fromParentId === BUFFER_ROOT_ID &&
      createdById.size === 0 &&
      deletedItems.length === 0;
    const isPurePromote =
      deletedItems.length === 1 &&
      deletedItems[0].parentId === BUFFER_ROOT_ID &&
      createdById.size === 1 &&
      movedItems.length === 0;
    if (isPureMove || isPurePromote) {
      inlineBufferEntityId = bufferSourceIds[0];
    }
  }

  return {
    targets,
    created: createdList,
    moved: movedList,
    createdTitles: createdList.map((c) => c.title),
    movedTitles: movedList.map((m) => m.title),
    updatedIds: [...movedItems.map((m) => m.id), ...inPlaceUpdates.map((u) => u.id)],
    updatedTitles: inPlaceUpdates.map((u) => u.title),
    deletedIds: deletedItems.map((d) => d.id),
    deletedTitles: deletedItems.map((d) => d.title),
    bufferSourceIds,
    inlineBufferEntityId,
    problems,
  };
}

@entityType("Suggestion")
export class Suggestion extends Entity<SuggestionData> {
  static create(opts: { delta: DeltaData; note?: string; rank?: number }): Suggestion {
    return new Suggestion({
      id: createId(),
      parent_id: SUGGESTIONS_ROOT_ID,
      delta_json: JSON.stringify(opts.delta),
      note: opts.note ?? "",
      rank: opts.rank ?? 1,
      created_at: new Date().toISOString(),
    });
  }

  get deltaJson(): string {
    return this._data.delta_json;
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
