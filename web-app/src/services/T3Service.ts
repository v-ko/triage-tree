import { runInAction } from "mobx";
import { SERVER_BASE_URL } from "../config";
import type { AppViewState } from "../AppViewState";
import type { AgentDisplayState, T3PendingRequest } from "../model/Agent";

export type T3DisplayState = AgentDisplayState;
export type { T3PendingRequest };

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

export interface T3TrackedFolder {
  name: string;
  path: string;
}

export interface T3CatalogProject {
  id: string;
  title: string;
  workspace_root: string;
  tracked_folders?: T3TrackedFolder[];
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

interface T3StatusResponse {
  connected?: boolean;
  environment_id?: string | null;
  active_thread_id?: string | null;
  catalog?: T3Catalog;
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

/**
 * Lightweight client for T3 Code bridge status/catalog and imperative commands.
 * All live `T3Thread` entity state flows over the single SivKit `/store/ws` connection.
 */
export class T3Service {
  private _state: AppViewState | null = null;
  private _pollTimer: number | null = null;
  private _stopped = false;
  private _onFocus: (() => void) | null = null;

  start(state: AppViewState): void {
    this._state = state;
    this._stopped = false;
    this._onFocus = () => {
      void this.refreshStatus();
    };
    window.addEventListener("focus", this._onFocus);
    void this.refreshStatus();
  }

  stop(): void {
    this._stopped = true;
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
    if (this._stopped || !this._state) return;
    if (this._pollTimer !== null) {
      window.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }

    let connected = false;
    try {
      const resp = await fetch(`${SERVER_BASE_URL}/api/t3/status`);
      if (resp.ok) {
        const data = (await resp.json()) as T3StatusResponse;
        connected = Boolean(data.connected);
        runInAction(() => {
          if (!this._state) return;
          this._state.t3Connected = connected;
          if (data.environment_id !== undefined) {
            this._state.t3EnvironmentId = data.environment_id ?? null;
          }
          if (data.active_thread_id !== undefined) {
            this._state.t3ActiveThreadId = data.active_thread_id ?? null;
          }
          if (data.catalog) {
            this._state.t3Catalog = data.catalog;
          }
        });
      }
    } catch {
      runInAction(() => {
        if (this._state) {
          this._state.t3Connected = false;
          this._state.t3ActiveThreadId = null;
        }
      });
    }

    if (!this._stopped) {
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
