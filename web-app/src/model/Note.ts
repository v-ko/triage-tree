import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import { createId } from "sivkit/util/base";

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

export interface NoteData extends EntityData {
  id: string;
  parent_id: string;
  content: NoteContent;
  style: NoteStyle;
  metadata: Record<string, unknown>;
  rank: number;
  created: string;
  modified: string;
}

export interface T3ThreadRef {
  threadId: string;
  environmentId: string | null;
}

const CANONICAL_T3_RE = /^t3-thread:\/\/v2\/([^/?#]+)\/([^/?#]+)\/?$/i;
const WEB_T3_RE = /^https?:\/\/app\.t3\.codes\/threads\/([^/?#]+)\/([^/?#]+)\/?$/i;
const DESKTOP_T3_RE = /^t3code(?:-[a-z]+)?:\/\/threads\/([^/?#]+)\/([^/?#]+)\/?$/i;
const SHORT_T3_RE = /^t3:\/\/thread\/([^/?#]+)\/?$/i;
const SHORT_T3_THREAD_RE = /^t3-thread:\/\/([^/?#]+)\/?$/i;

function safeDecodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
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
  if (!ref) return raw;
  const envId = ref.environmentId || fallbackEnvironmentId;
  const encTid = encodeURIComponent(ref.threadId);
  return envId
    ? `t3-thread://v2/${encodeURIComponent(envId)}/${encTid}`
    : `t3-thread://${encTid}`;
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

@entityType("Note")
export class Note extends Entity<NoteData> {
  static create(opts: {
    parentId: string;
    rank: number;
    text?: string;
    url?: string;
    metadata?: Record<string, unknown>;
    style?: NoteStyle;
  }): Note {
    const content: NoteContent = {};
    if (opts.text && opts.text.trim()) content.text = opts.text.trim();
    if (opts.url && opts.url.trim()) content.url = opts.url.trim();
    const now = new Date().toISOString();
    return new Note({
      id: createId(),
      parent_id: opts.parentId,
      content,
      style: opts.style ? { ...opts.style } : {},
      metadata: opts.metadata ? { ...opts.metadata } : {},
      rank: opts.rank,
      created: now,
      modified: now,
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
  get style(): NoteStyle {
    return this._data.style || {};
  }
  get metadata(): Record<string, unknown> {
    return this._data.metadata || {};
  }
  get rank(): number {
    return this._data.rank;
  }
  get created(): string {
    return this._data.created;
  }
  get modified(): string {
    return this._data.modified;
  }
  get t3Ref(): T3ThreadRef | null {
    return this.url ? parseT3ThreadUri(this.url) : null;
  }
}
