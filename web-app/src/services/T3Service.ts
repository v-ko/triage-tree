import { SERVER_BASE_URL } from "../config";
import {
  normalizeChatTarget,
  type ActiveChatInfo,
} from "../model/ActiveChatState";
import type { AgentDisplayState, T3PendingRequest } from "../model/Agent";
import {
  EMPTY_T3_CATALOG,
  type T3Catalog,
  type T3CatalogEffortDescriptor,
  type T3CatalogEffortValue,
  type T3CatalogModel,
  type T3CatalogProject,
  type T3CatalogProvider,
  type T3ModelSelection,
  type T3ModelSelectionOption,
  type T3TrackedFolder,
} from "../model/t3Catalog";
import { readErrorDetail } from "./httpUtils";

export type T3DisplayState = AgentDisplayState;
export type {
  T3Catalog,
  T3CatalogEffortDescriptor,
  T3CatalogEffortValue,
  T3CatalogModel,
  T3CatalogProject,
  T3CatalogProvider,
  T3ModelSelection,
  T3ModelSelectionOption,
  T3PendingRequest,
  T3TrackedFolder,
};
export { EMPTY_T3_CATALOG };

export interface T3StatusUpdate {
  connected: boolean;
  environmentId?: string | null;
  activeChat?: ActiveChatInfo;
  catalog?: T3Catalog;
}

export interface T3ThreadLiveState {
  thread_id: string;
  title: string;
  status: string;
  display_state: T3DisplayState;
  settled: boolean;
  unread: boolean;
  archived: boolean;
  pinned: boolean;
  snoozed: boolean;
  snoozed_until?: string | null;
  is_subagent?: boolean;
  is_running: boolean;
  pending_request: T3PendingRequest | null;
  updated_at: string;
}

export type T3StateAction =
  | "settle"
  | "unsettle"
  | "snooze"
  | "unsnooze"
  | "visit"
  | "mark_unread"
  | "archive"
  | "unarchive";

export interface AssignNewAgentResult {
  thread_id: string;
  uri: string;
  title: string;
  project_id: string;
  model_selection: T3ModelSelection;
}

export interface ForkThreadResult {
  thread_id: string;
  source_thread_id: string;
  uri: string;
  title: string;
}

interface T3StatusResponse {
  connected?: boolean;
  environment_id?: string | null;
  active_thread_id?: string | null;
  active_chat?: {
    target?: string;
    thread_id?: string | null;
    connected?: boolean;
  };
  catalog?: T3Catalog;
}

/**
 * Lightweight client for T3 Code bridge status/catalog and imperative commands.
 * All live `T3Thread` entity state flows over the single SivKit `/store/ws` connection.
 */
export class T3Service {
  private _onStatusUpdate: ((update: T3StatusUpdate) => void) | null = null;
  private _pollTimer: number | null = null;
  private _pollAbort: AbortController | null = null;
  private _stopped = true;
  private _generation = 0;
  private _pollSeq = 0;
  private _onFocus: (() => void) | null = null;

  start(onStatusUpdate: (update: T3StatusUpdate) => void): void {
    this.stop();
    this._onStatusUpdate = onStatusUpdate;
    this._stopped = false;
    const gen = ++this._generation;
    this._onFocus = () => {
      if (!this._stopped && this._generation === gen) {
        void this.refreshStatus();
      }
    };
    window.addEventListener("focus", this._onFocus);
    void this.refreshStatus();
  }

  stop(): void {
    this._stopped = true;
    this._generation += 1;
    this._onStatusUpdate = null;
    if (this._pollAbort) {
      this._pollAbort.abort();
      this._pollAbort = null;
    }
    if (this._pollTimer !== null) {
      window.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._onFocus) {
      window.removeEventListener("focus", this._onFocus);
      this._onFocus = null;
    }
  }

  async refreshStatus(): Promise<void> {
    if (this._stopped || !this._onStatusUpdate) return;
    if (this._pollTimer !== null) {
      window.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._pollAbort) {
      this._pollAbort.abort();
      this._pollAbort = null;
    }

    const gen = this._generation;
    const pollSeq = ++this._pollSeq;
    const controller = new AbortController();
    this._pollAbort = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), 8_000);
    let connected = false;
    try {
      const resp = await fetch(`${SERVER_BASE_URL}/api/t3/status`, {
        signal: controller.signal,
      });
      if (this._stopped || gen !== this._generation || pollSeq !== this._pollSeq) return;
      if (resp.ok) {
        const data = (await resp.json()) as T3StatusResponse;
        if (this._stopped || gen !== this._generation || pollSeq !== this._pollSeq) return;
        connected = Boolean(data.connected);
        const activeChat: ActiveChatInfo | undefined = data.active_chat
          ? {
              target: normalizeChatTarget(data.active_chat.target),
              threadId:
                typeof data.active_chat.thread_id === "string" && data.active_chat.thread_id.trim()
                  ? data.active_chat.thread_id.trim()
                  : null,
              connected: Boolean(data.active_chat.connected),
            }
          : undefined;
        this._onStatusUpdate?.({
          connected,
          environmentId: data.environment_id !== undefined ? (data.environment_id ?? null) : undefined,
          activeChat,
          catalog: data.catalog,
        });
      } else {
        this._onStatusUpdate?.({
          connected: false,
        });
      }
    } catch {
      if (this._stopped || gen !== this._generation || pollSeq !== this._pollSeq) return;
      this._onStatusUpdate?.({
        connected: false,
      });
    } finally {
      window.clearTimeout(timeoutId);
      if (this._pollAbort === controller) {
        this._pollAbort = null;
      }
    }

    if (!this._stopped && gen === this._generation && pollSeq === this._pollSeq) {
      const delayMs = connected ? 20_000 : 4_000;
      this._pollTimer = window.setTimeout(() => {
        this._pollTimer = null;
        void this.refreshStatus();
      }, delayMs);
    }
  }

  async updateThreadState(
    threadId: string,
    action: T3StateAction,
    opts?: { snoozedUntil?: string }
  ): Promise<void> {
    const body: Record<string, unknown> = { action };
    if (opts?.snoozedUntil) body.snoozed_until = opts.snoozedUntil;
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(threadId)}/state`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    );
    if (!resp.ok) {
      const detail = await resp.text().catch(() => resp.statusText);
      throw new Error(detail || `HTTP ${resp.status}`);
    }
  }

  async renameThread(
    threadId: string,
    opts: { title?: string; randomName?: boolean }
  ): Promise<{ title: string }> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(threadId)}/rename`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: opts.title ?? "",
          random_name: Boolean(opts.randomName),
        }),
      }
    );
    if (!resp.ok) {
      if (resp.status === 404 || resp.status === 405) {
        throw new Error("Restart the triage-tree server to enable renaming agents.");
      }
      const detail = await resp.text().catch(() => resp.statusText);
      throw new Error(detail || `HTTP ${resp.status}`);
    }
    return (await resp.json()) as { title: string };
  }

  async sendPrompt(threadId: string, text: string): Promise<void> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(threadId)}/prompt`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      }
    );
    if (!resp.ok) {
      const detail = await resp.text().catch(() => resp.statusText);
      throw new Error(detail || `HTTP ${resp.status}`);
    }
  }

  async cancelTurn(threadId: string): Promise<void> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(threadId)}/cancel`,
      { method: "POST" }
    );
    if (!resp.ok) {
      const detail = await resp.text().catch(() => resp.statusText);
      throw new Error(detail || `HTTP ${resp.status}`);
    }
  }

  async resolvePermission(
    threadId: string,
    requestId: string,
    approved: boolean,
    note: string = ""
  ): Promise<void> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(threadId)}/permission`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_id: requestId, approved, note }),
      }
    );
    if (!resp.ok) {
      const detail = await resp.text().catch(() => resp.statusText);
      throw new Error(detail || `HTTP ${resp.status}`);
    }
  }

  async openThreadInT3(
    threadId: string,
    environmentId?: string | null
  ): Promise<void> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(threadId)}/open`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ environment_id: environmentId ?? null }),
      }
    );
    if (!resp.ok) {
      const detail = await resp.text().catch(() => resp.statusText);
      throw new Error(detail || `HTTP ${resp.status}`);
    }
  }

  async openChatWindow(threadId: string): Promise<void> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(threadId)}/open-chat`,
      {
        method: "POST",
      }
    );
    if (!resp.ok) {
      let message = resp.statusText;
      const raw = await resp.text().catch(() => "");
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { detail?: string };
          message = parsed.detail || raw;
        } catch {
          message = raw;
        }
      }
      throw new Error(message || `HTTP ${resp.status}`);
    }
  }

  async assignNewAgent(
    itemId: string,
    opts: {
      projectId?: string;
      modelSelection?: T3ModelSelection;
      title?: string;
      worktreePath?: string | null;
      branch?: string | null;
      notify?: boolean;
    } = {}
  ): Promise<AssignNewAgentResult> {
    const body: Record<string, unknown> = {
      notify: opts.notify ?? true,
    };
    if (opts.projectId) body.project_id = opts.projectId;
    if (opts.modelSelection) body.model_selection = opts.modelSelection;
    if (opts.title && opts.title.trim()) body.title = opts.title.trim();
    if (opts.worktreePath) body.worktree_path = opts.worktreePath;
    if (opts.branch) body.branch = opts.branch;

    const resp = await fetch(
      `${SERVER_BASE_URL}/api/items/${encodeURIComponent(itemId)}/assign-new-agent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    );
    if (!resp.ok) {
      if (resp.status === 404 || resp.status === 405) {
        throw new Error(
          "Endpoint unavailable — restart the triage-tree server to enable spawning new agents."
        );
      }
      const detail = await readErrorDetail(resp);
      throw new Error(detail);
    }
    return (await resp.json()) as AssignNewAgentResult;
  }

  async forkThread(
    sourceThreadId: string,
    opts: {
      title?: string;
      targetItemId?: string;
      addToBuffer?: boolean;
      notify?: boolean;
    } = {}
  ): Promise<ForkThreadResult> {
    const body: Record<string, unknown> = {
      notify: Boolean(opts.notify),
    };
    if (opts.title && opts.title.trim()) body.title = opts.title.trim();
    if (opts.targetItemId) body.target_item_id = opts.targetItemId;
    if (opts.addToBuffer) body.add_to_buffer = true;

    const resp = await fetch(
      `${SERVER_BASE_URL}/api/t3/threads/${encodeURIComponent(sourceThreadId)}/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    );
    if (!resp.ok) {
      if (resp.status === 404 || resp.status === 405) {
        const detail = await readErrorDetail(resp);
        if (resp.status === 405 || (/not found/i.test(detail) && !/TaskItem|Project/i.test(detail))) {
          throw new Error(
            "Endpoint unavailable — restart the triage-tree server to enable forking agents."
          );
        }
        throw new Error(detail);
      }
      const detail = await readErrorDetail(resp);
      throw new Error(detail);
    }
    return (await resp.json()) as ForkThreadResult;
  }
}
