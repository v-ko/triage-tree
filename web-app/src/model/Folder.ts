import { entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import { TreeNode, TreeNodeData } from "./TreeNode";

export type FolderBackgroundTone = "auto" | "light" | "dark";

export interface FolderBackground {
  blob: string;
  pos_x: number;
  pos_y: number;
  zoom: number;
  dim: number | null;
  tone: FolderBackgroundTone;
  auto_dim?: number;
  auto_dim_dark?: number;
  auto_tone?: "light" | "dark";
}

const SAFE_BLOB_PATH_RE = /^[a-f0-9]{2}\/[a-f0-9]{16,64}\.(?:png|jpe?g|webp|gif)$/i;

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n * 1000) / 1000));
}

export function normalizeFolderBackground(raw: unknown): FolderBackground | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const blob = typeof obj.blob === "string" ? obj.blob.trim() : "";
  if (!blob || !SAFE_BLOB_PATH_RE.test(blob)) return null;

  const tone: FolderBackgroundTone =
    obj.tone === "light" || obj.tone === "dark" || obj.tone === "auto" ? obj.tone : "auto";
  const dim =
    obj.dim === null || obj.dim === undefined || obj.dim === ""
      ? null
      : clampNum(obj.dim, 0, 1, 0.35);

  const out: FolderBackground = {
    blob,
    pos_x: clampNum(obj.pos_x, 0, 100, 50),
    pos_y: clampNum(obj.pos_y, 0, 100, 50),
    zoom: clampNum(obj.zoom, 1, 3, 1),
    dim,
    tone,
  };
  if (obj.auto_dim !== undefined && obj.auto_dim !== null) {
    out.auto_dim = clampNum(obj.auto_dim, 0, 1, 0.35);
  }
  if (obj.auto_dim_dark !== undefined && obj.auto_dim_dark !== null) {
    out.auto_dim_dark = clampNum(obj.auto_dim_dark, 0, 1, 0.5);
  }
  if (obj.auto_tone === "light" || obj.auto_tone === "dark") {
    out.auto_tone = obj.auto_tone;
  }
  return out;
}

export function areFolderBackgroundsEqual(
  a: FolderBackground | null,
  b: FolderBackground | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.blob === b.blob &&
    a.pos_x === b.pos_x &&
    a.pos_y === b.pos_y &&
    a.zoom === b.zoom &&
    a.dim === b.dim &&
    a.tone === b.tone &&
    a.auto_dim === b.auto_dim &&
    a.auto_dim_dark === b.auto_dim_dark &&
    a.auto_tone === b.auto_tone
  );
}

export interface FolderData extends TreeNodeData {
  title: string;
  description: string;
  is_project: boolean;
  is_periodic: boolean;
  period: string | null;
  period_days: string | null;
  period_anchor: string | null;
  period_leeway: string | null;
  done: boolean;
  importance: number | null;
  frozen: boolean;
  leeway_until: string | null;
  leeway_since: string | null;
  depends_on: string[];
  t3_project_id: string | null;
  background: FolderBackground | null;
  private: boolean;
  archived_at: string | null;
  metadata: Record<string, string>;
}

@entityType("Folder")
export class Folder extends TreeNode<FolderData> {
  static create(opts: {
    parentId: string;
    title: string;
    rank: number;
    description?: string;
    isProject?: boolean;
    isPeriodic?: boolean;
    period?: string | null;
    periodDays?: string | null;
    periodAnchor?: string | null;
    periodLeeway?: string | null;
    done?: boolean;
    importance?: number | null;
    frozen?: boolean;
    leewayUntil?: string | null;
    leewaySince?: string | null;
    dependsOn?: string[];
    t3ProjectId?: string | null;
    background?: FolderBackground | null;
    isPrivate?: boolean;
    archivedAt?: string | null;
    createdAt?: string;
    metadata?: Record<string, string>;
    id?: string;
  }): Folder {
    const periodicFlag = Boolean(opts.isPeriodic || opts.period);
    const projectFlag = periodicFlag ? false : (opts.isProject ?? false);
    return new Folder({
      id: opts.id ?? createId(),
      parent_id: opts.parentId,
      rank: opts.rank,
      created_at: opts.createdAt ?? new Date().toISOString(),
      title: opts.title,
      description: opts.description ?? "",
      is_project: projectFlag,
      is_periodic: periodicFlag,
      period: periodicFlag ? (opts.period ?? "1w") : null,
      period_days: periodicFlag ? (opts.periodDays ?? null) : null,
      period_anchor: periodicFlag ? (opts.periodAnchor ?? null) : null,
      period_leeway: periodicFlag ? (opts.periodLeeway ?? null) : null,
      done: opts.done ?? false,
      importance: opts.importance ?? null,
      frozen: opts.frozen ?? false,
      leeway_until: periodicFlag ? null : (opts.leewayUntil ?? null),
      leeway_since: periodicFlag ? null : (opts.leewaySince ?? null),
      depends_on: opts.dependsOn ? [...opts.dependsOn] : [],
      t3_project_id: opts.t3ProjectId ?? null,
      background: projectFlag ? normalizeFolderBackground(opts.background) : null,
      private: opts.isPrivate ?? false,
      archived_at: opts.archivedAt ?? null,
      metadata: { ...(opts.metadata ?? {}) },
    });
  }

  get title(): string {
    return this._data.title;
  }
  get description(): string {
    return this._data.description;
  }
  get isProject(): boolean {
    return Boolean(this._data.is_project);
  }
  get isPeriodic(): boolean {
    return Boolean(this._data.is_periodic);
  }
  get period(): string | null {
    return this._data.period ?? null;
  }
  get periodDays(): string | null {
    return this._data.period_days ?? null;
  }
  get periodAnchor(): string | null {
    return this._data.period_anchor ?? null;
  }
  get periodLeeway(): string | null {
    return this._data.period_leeway ?? null;
  }
  get done(): boolean {
    return Boolean(this._data.done);
  }
  get importance(): number | null {
    return this._data.importance ?? null;
  }
  get frozen(): boolean {
    return Boolean(this._data.frozen);
  }
  get leewayUntil(): string | null {
    return this._data.leeway_until ?? null;
  }
  get leewaySince(): string | null {
    return this._data.leeway_since ?? null;
  }
  get dependsOn(): string[] {
    return this._data.depends_on ?? [];
  }
  get t3ProjectId(): string | null {
    return this._data.t3_project_id;
  }
  get background(): FolderBackground | null {
    return normalizeFolderBackground(this._data.background);
  }
  get isPrivate(): boolean {
    return this._data.private;
  }
  get archivedAt(): string | null {
    return this._data.archived_at;
  }
  get metadata(): Record<string, string> {
    return this._data.metadata;
  }
}
