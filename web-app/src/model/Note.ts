import { entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";
import { TreeNode, TreeNodeData } from "./TreeNode";

export interface NoteContent {
  text?: string;
  url?: string;
  [key: string]: unknown;
}

export interface NoteStyle {
  color_role?: string;
  background_color_role?: string;
  [key: string]: unknown;
}

export interface NoteData extends TreeNodeData {
  content: NoteContent;
  style: NoteStyle;
  metadata: Record<string, unknown>;
  modified_at: string;
  private: boolean;
  archived_at: string | null;
}

export interface T3ThreadRef {
  threadId: string;
  environmentId: string | null;
}

export type LocalFileKind = "review" | "doc" | "file";

const CANONICAL_T3_RE = /^t3-thread:\/\/v2\/([^/?#]+)\/([^/?#]+)\/?$/i;
const WEB_T3_RE = /^https?:\/\/app\.t3\.codes\/threads\/([^/?#]+)\/([^/?#]+)\/?$/i;
const DESKTOP_T3_RE = /^t3code(?:-[a-z]+)?:\/\/threads\/([^/?#]+)\/([^/?#]+)\/?$/i;
const SHORT_T3_RE = /^t3:\/\/thread\/([^/?#]+)\/?$/i;
const SHORT_T3_THREAD_RE = /^t3-thread:\/\/([^/?#]+)\/?$/i;
const FILE_URI_RE = /^file:\/\/([^/?#]*)(\/[^?#]*)(?:[?#].*)?$/i;
const BAD_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;

function safeDecodeSegment(segment: string): string | null {
  if (BAD_PERCENT_RE.test(segment)) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function parseFileUri(uri: string): string | null {
  const raw = (uri || "").trim();
  if (!raw || raw.includes("\0")) return null;

  const fileMatch = raw.match(FILE_URI_RE);
  if (fileMatch) {
    const host = fileMatch[1];
    if (host && host.toLowerCase() !== "localhost") return null;
    const decoded = safeDecodeSegment(fileMatch[2]);
    if (!decoded || decoded.includes("\0") || !decoded.startsWith("/")) return null;
    return decoded;
  }

  // Raw POSIX absolute path (reject protocol-relative //example.com/...)
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return raw;
  }

  return null;
}

export function toCanonicalFileUri(absPath: string): string {
  const encoded = absPath
    .split("/")
    .map((seg) =>
      encodeURIComponent(seg).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
      )
    )
    .join("/");
  return `file://${encoded}`;
}

export function classifyLocalFileUri(uri: string): LocalFileKind | null {
  const filePath = parseFileUri(uri);
  if (!filePath) return null;
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".review.md")) return "review";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "doc";
  return "file";
}

export function fileBasenameFromUri(uri: string): string {
  const filePath = parseFileUri(uri);
  if (!filePath) return "";
  const trimmed = filePath.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function extractDroppedResourceUris(dt: DataTransfer): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string) => {
    const clean = candidate.trim();
    if (!clean) return;
    if (
      parseFileUri(clean) !== null ||
      parseT3ThreadUri(clean) !== null ||
      /^https?:\/\//i.test(clean)
    ) {
      const norm = normalizeResourceUri(clean);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        results.push(norm);
      }
    }
  };

  const uriList = dt.getData("text/uri-list");
  if (uriList) {
    for (const line of uriList.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      push(trimmed);
    }
  }
  if (results.length > 0) return results;

  const plain = dt.getData("text/plain");
  if (plain) {
    for (const line of plain.split(/\r?\n/)) {
      push(line);
    }
  }
  return results;
}

export function parseT3ThreadUri(uri: string): T3ThreadRef | null {
  const raw = (uri || "").trim();
  if (!raw) return null;

  const canonical = raw.match(CANONICAL_T3_RE);
  if (canonical) {
    const environmentId = safeDecodeSegment(canonical[1]);
    const threadId = safeDecodeSegment(canonical[2]);
    if (!environmentId || !threadId) return null;
    return { environmentId, threadId };
  }

  const web = raw.match(WEB_T3_RE) ?? raw.match(DESKTOP_T3_RE);
  if (web) {
    const environmentId = safeDecodeSegment(web[1]);
    const threadId = safeDecodeSegment(web[2]);
    if (!environmentId || !threadId) return null;
    return { environmentId, threadId };
  }

  const short = raw.match(SHORT_T3_RE) ?? raw.match(SHORT_T3_THREAD_RE);
  if (short) {
    const threadId = safeDecodeSegment(short[1]);
    if (!threadId || threadId.toLowerCase() === "v2") return null;
    return { environmentId: null, threadId };
  }

  return null;
}

export function isLocalT3Ref(
  ref: T3ThreadRef | null,
  localEnvironmentId: string | null
): boolean {
  if (!ref) return false;
  if (!ref.environmentId || !localEnvironmentId) return true;
  return ref.environmentId === localEnvironmentId;
}

export function t3ThreadWebUrl(
  uri: string,
  fallbackEnvironmentId: string | null = null
): string | null {
  const ref = parseT3ThreadUri(uri);
  if (!ref) return null;
  const envId = ref.environmentId || fallbackEnvironmentId;
  if (!envId) return null;
  return `https://app.t3.codes/threads/${encodeURIComponent(envId)}/${encodeURIComponent(ref.threadId)}`;
}

export function normalizeResourceUri(
  uri: string,
  fallbackEnvironmentId: string | null = null
): string {
  const raw = (uri || "").trim();
  if (!raw) return "";
  const ref = parseT3ThreadUri(raw);
  if (ref) {
    const envId = ref.environmentId || fallbackEnvironmentId;
    const encTid = encodeURIComponent(ref.threadId);
    return envId
      ? `t3-thread://v2/${encodeURIComponent(envId)}/${encTid}`
      : `t3-thread://${encTid}`;
  }
  const filePath = parseFileUri(raw);
  if (filePath) {
    return toCanonicalFileUri(filePath);
  }
  return raw;
}

export function sameT3AgentUri(
  aUri: string,
  bUri: string,
  localEnvironmentId: string | null = null
): boolean {
  const aNorm = normalizeResourceUri(aUri, localEnvironmentId);
  const bNorm = normalizeResourceUri(bUri, localEnvironmentId);
  if (!aNorm || !bNorm) return false;
  if (aNorm === bNorm) return true;
  const aRef = parseT3ThreadUri(aNorm);
  const bRef = parseT3ThreadUri(bNorm);
  if (aRef && bRef && aRef.threadId === bRef.threadId) {
    return (
      !aRef.environmentId ||
      !bRef.environmentId ||
      aRef.environmentId === bRef.environmentId
    );
  }
  return false;
}

export function splitNoteTitleAndBody(text: string): { title: string; body: string } {
  const raw = text || "";
  const nl = raw.indexOf("\n");
  if (nl < 0) return { title: raw, body: "" };
  return {
    title: raw.slice(0, nl),
    body: raw.slice(nl + 1).replace(/^\n+/, ""),
  };
}

export function joinNoteTitleAndBody(title: string, body: string): string {
  const cleanBody = body.trim();
  if (!cleanBody) return title;
  return `${title}\n\n${cleanBody}`;
}

/**
 * Lightweight note for buffer jottings, pre-issue tree nodes, and local file/URL links (`content.url`).
 *
 * Note for future tracker integrations: URL/file link Notes (`content.url`) are local-only
 * working references and must NOT be synced to external issue trackers — pinned plans and
 * specs belong directly in `TaskItem.description` (the issue body).
 */
@entityType("Note")
export class Note extends TreeNode<NoteData> {
  static create(opts: {
    id?: string;
    parentId: string;
    rank: number;
    text?: string;
    url?: string;
    metadata?: Record<string, unknown>;
    style?: NoteStyle;
    private?: boolean;
    archived_at?: string | null;
    created_at?: string;
  }): Note {
    const content: NoteContent = {};
    if (opts.text !== undefined && opts.text.trim()) content.text = opts.text;
    if (opts.url && opts.url.trim()) content.url = opts.url.trim();
    const now = opts.created_at ?? new Date().toISOString();
    return new Note({
      id: opts.id ?? createId(),
      parent_id: opts.parentId,
      rank: opts.rank,
      created_at: now,
      content,
      style: opts.style ? { ...opts.style } : {},
      metadata: opts.metadata ? { ...opts.metadata } : {},
      modified_at: now,
      private: opts.private ?? false,
      archived_at: opts.archived_at ?? null,
    });
  }

  get content(): NoteContent {
    return this._data.content || {};
  }
  get text(): string {
    const t = this._data.content?.text;
    return typeof t === "string" ? t : "";
  }
  get url(): string {
    const u = this._data.content?.url;
    return typeof u === "string" ? u : "";
  }
  get titleLine(): string {
    if (this.filePath) return this.fileBasename || this.filePath;
    return splitNoteTitleAndBody(this.text).title || this.fileBasename || this.url || "";
  }
  get bodyText(): string {
    return splitNoteTitleAndBody(this.text).body;
  }
  get style(): NoteStyle {
    return this._data.style || {};
  }
  get metadata(): Record<string, unknown> {
    return this._data.metadata || {};
  }
  get modifiedAt(): string {
    return this._data.modified_at;
  }
  get isPrivate(): boolean {
    return this._data.private;
  }
  get archivedAt(): string | null {
    return this._data.archived_at;
  }
  get t3Ref(): T3ThreadRef | null {
    return this.url ? parseT3ThreadUri(this.url) : null;
  }
  get filePath(): string | null {
    return this.url ? parseFileUri(this.url) : null;
  }
  get localFileKind(): LocalFileKind | null {
    return this.url ? classifyLocalFileUri(this.url) : null;
  }
  get fileBasename(): string {
    return this.url ? fileBasenameFromUri(this.url) : "";
  }
}
