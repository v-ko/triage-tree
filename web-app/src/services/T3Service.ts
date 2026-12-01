import { runInAction } from "mobx";
import { SERVER_BASE_URL, t3StateWsUrl } from "../config";
import type { AppViewState } from "../AppViewState";

export type T3DisplayState =
  | "regular"
  | "settled"
  | "frozen"
  | "done"
  | "running"
  | "waiting"
  | "error";

export interface T3PendingRequest {
  request_id: string;
  summary: string;
  created_at: string;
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

export interface T3ModelSelectionOption {
  id: string;
  value: string;
}

export interface T3ModelSelection {
  instanceId: string;
  model: string;
  options?: T3ModelSelectionOption[];
}

export interface T3CatalogEffortValue {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface T3CatalogEffortDescriptor {
  id: string;
  label: string;
  defaultValue: string;
  values: T3CatalogEffortValue[];
}

export interface T3CatalogModel {
  slug: string;
  name: string;
  effort: T3CatalogEffortDescriptor | null;
}

export interface T3CatalogProvider {
  id: string;
  name: string;
  driver: string;
  status: string;
  models: T3CatalogModel[];
}

export interface T3CatalogProject {
  id: string;
  title: string;
  workspace_root: string;
  default_model_selection: T3ModelSelection | null;
}

export interface T3Catalog {
  projects: T3CatalogProject[];
  providers: T3CatalogProvider[];
  default_project_id: string | null;
  default_model_selection: T3ModelSelection | null;
}

export const EMPTY_T3_CATALOG: T3Catalog = {
  projects: [],
  providers: [],
  default_project_id: null,
  default_model_selection: null,
};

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

async function readErrorDetail(resp: Response): Promise<string> {
  const raw = await resp.text().catch(() => "");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { detail?: unknown };
      if (typeof parsed?.detail === "string" && parsed.detail.trim()) {
        return parsed.detail.trim();
      }
    } catch {
      // Plain text error body
    }
    return raw;
  }
  return resp.statusText || `HTTP ${resp.status}`;
}

interface StateWsFrame {
  type: "snapshot" | "thread" | "thread_removed" | "connection" | "catalog";
  connected?: boolean;
  environment_id?: string | null;
  threads?: Record<string, T3ThreadLiveState>;
  catalog?: T3Catalog;
  thread_id?: string;
  state?: T3ThreadLiveState;
}

export class T3Service {
  private _ws: WebSocket | null = null;
  private _state: AppViewState | null = null;
  private _reconnectTimer: number | null = null;
  private _retryMs = 1000;
  private _stopped = false;

  start(state: AppViewState): void {
    this._state = state;
    this._stopped = false;
    this._connect();
  }

  stop(): void {
    this._stopped = true;
    if (this._reconnectTimer !== null) {
      window.clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._ws) {
      this._ws.close();
      this._ws = null;
    }
  }

  private _connect(): void {
    if (this._stopped || !this._state) return;
    if (this._ws) {
      this._ws.close();
      this._ws = null;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(t3StateWsUrl());
    } catch {
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;

    ws.onopen = () => {
      this._retryMs = 1000;
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string" || !this._state) return;
      let msg: StateWsFrame;
      try {
        msg = JSON.parse(ev.data) as StateWsFrame;
      } catch {
        return;
      }
      this._applyFrame(this._state, msg);
    };

    ws.onclose = () => {
      if (this._ws === ws) this._ws = null;
      if (this._state) {
        runInAction(() => {
          if (this._state) this._state.t3Connected = false;
        });
      }
      this._scheduleReconnect();
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private _scheduleReconnect(): void {
    if (this._stopped || this._reconnectTimer !== null) return;
    const delay = this._retryMs;
    this._retryMs = Math.min(this._retryMs * 2, 5000);
    this._reconnectTimer = window.setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, delay);
  }

  private _applyFrame(appState: AppViewState, msg: StateWsFrame): void {
    runInAction(() => {
      if (msg.type === "snapshot") {
        appState.t3Connected = Boolean(msg.connected);
        if (msg.environment_id !== undefined) {
          appState.t3EnvironmentId = msg.environment_id ?? null;
        }
        appState.t3ThreadsById.clear();
        if (msg.threads) {
          for (const [tid, st] of Object.entries(msg.threads)) {
            appState.t3ThreadsById.set(tid, st);
          }
        }
        if (msg.catalog) {
          appState.t3Catalog = msg.catalog;
        }
      } else if (msg.type === "catalog" && msg.catalog) {
        appState.t3Catalog = msg.catalog;
      } else if (msg.type === "connection") {
        appState.t3Connected = Boolean(msg.connected);
        if (msg.environment_id !== undefined) {
          appState.t3EnvironmentId = msg.environment_id ?? null;
        }
      } else if (msg.type === "thread" && msg.thread_id && msg.state) {
        appState.t3ThreadsById.set(msg.thread_id, msg.state);
      } else if (msg.type === "thread_removed" && msg.thread_id) {
        appState.t3ThreadsById.delete(msg.thread_id);
      }
    });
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

  async assignNewAgent(
    itemId: string,
    opts: {
      projectId?: string;
      modelSelection?: T3ModelSelection;
      title?: string;
      notify?: boolean;
    } = {}
  ): Promise<AssignNewAgentResult> {
    const body: Record<string, unknown> = {
      notify: opts.notify ?? true,
    };
    if (opts.projectId) body.project_id = opts.projectId;
    if (opts.modelSelection) body.model_selection = opts.modelSelection;
    if (opts.title && opts.title.trim()) body.title = opts.title.trim();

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
        if (resp.status === 405 || /not found/i.test(detail) && !/TaskItem/i.test(detail)) {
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
