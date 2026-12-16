import { SERVER_BASE_URL } from "../config";
import type { AgentDispatchKind } from "../actions/notes";
import { readErrorDetail } from "./httpUtils";
import type {
  IssueWorktreeBindingData,
  ProjectWorkspaceData,
  QueuedActionData,
  WorktreeSlotData,
} from "../model/Worktree";

export interface DispatchIssueResponse {
  status: "dispatched" | "queued";
  slot_id?: string;
  issue_id: string;
  agent_id: string;
  action_kind: string;
  command_id?: string;
  locked_notice?: boolean;
  entry?: QueuedActionData;
  locked_by_issue_id?: string | null;
  locked_by_title?: string | null;
}

export class WorktreeService {
  async setProjectWorkspace(
    projectId: string,
    repoPath: string | null,
    worktreesBaseDir?: string | null
  ): Promise<{ workspace: ProjectWorkspaceData | null; worktrees: WorktreeSlotData[] }> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/projects/${encodeURIComponent(projectId)}/workspace`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repo_path: repoPath,
          ...(worktreesBaseDir !== undefined ? { worktrees_base_dir: worktreesBaseDir } : {}),
        }),
      }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    return (await resp.json()) as {
      workspace: ProjectWorkspaceData | null;
      worktrees: WorktreeSlotData[];
    };
  }

  async refreshProjectWorktrees(projectId: string, fetchRemote: boolean = true): Promise<WorktreeSlotData[]> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/projects/${encodeURIComponent(projectId)}/worktrees/refresh?fetch=${fetchRemote ? "true" : "false"}`,
      { method: "POST" }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    const data = (await resp.json()) as { worktrees: WorktreeSlotData[] };
    return data.worktrees;
  }

  async pullWorktree(slotId: string): Promise<{ ok: boolean; slot: WorktreeSlotData | null; output: string }> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/worktrees/${encodeURIComponent(slotId)}/pull`,
      { method: "POST" }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    return (await resp.json()) as { ok: boolean; slot: WorktreeSlotData | null; output: string };
  }

  async pushWorktree(slotId: string): Promise<{ ok: boolean; slot: WorktreeSlotData | null; output: string }> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/worktrees/${encodeURIComponent(slotId)}/push`,
      { method: "POST" }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    return (await resp.json()) as { ok: boolean; slot: WorktreeSlotData | null; output: string };
  }

  async createWorktree(
    projectId: string,
    opts: {
      branch: string;
      baseRef?: string;
      worktreePath?: string;
      bindIssueId?: string;
    }
  ): Promise<WorktreeSlotData> {
    const body: Record<string, unknown> = { branch: opts.branch };
    if (opts.baseRef?.trim()) body.base_ref = opts.baseRef.trim();
    if (opts.worktreePath?.trim()) body.worktree_path = opts.worktreePath.trim();
    if (opts.bindIssueId?.trim()) body.bind_issue_id = opts.bindIssueId.trim();
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/projects/${encodeURIComponent(projectId)}/worktrees`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    const data = (await resp.json()) as { worktree: WorktreeSlotData };
    return data.worktree;
  }

  async bindIssueWorktree(
    itemId: string,
    slotId: string | null
  ): Promise<IssueWorktreeBindingData | null> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/items/${encodeURIComponent(itemId)}/worktree`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slot_id: slotId }),
      }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    const data = (await resp.json()) as { binding: IssueWorktreeBindingData | null };
    return data.binding;
  }

  async dispatchIssue(
    itemId: string,
    kind: AgentDispatchKind,
    force: boolean = false
  ): Promise<DispatchIssueResponse> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/items/${encodeURIComponent(itemId)}/dispatch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, force }),
      }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    return (await resp.json()) as DispatchIssueResponse;
  }

  async releaseWorktree(slotId: string): Promise<void> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/worktrees/${encodeURIComponent(slotId)}/release`,
      { method: "POST" }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
  }

  async cancelQueuedAction(slotId: string, entryId: string): Promise<void> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/worktrees/${encodeURIComponent(slotId)}/queue/${encodeURIComponent(entryId)}`,
      { method: "DELETE" }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
  }

  async reorderQueuedAction(
    slotId: string,
    entryId: string,
    index: number
  ): Promise<QueuedActionData[]> {
    const resp = await fetch(
      `${SERVER_BASE_URL}/api/worktrees/${encodeURIComponent(slotId)}/queue/${encodeURIComponent(entryId)}/reorder`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ index }),
      }
    );
    if (!resp.ok) throw new Error(await readErrorDetail(resp));
    const data = (await resp.json()) as { entries: QueuedActionData[] };
    return data.entries;
  }

  async getDrainErrors(): Promise<Record<string, string>> {
    const resp = await fetch(`${SERVER_BASE_URL}/api/worktrees/errors`);
    if (!resp.ok) return {};
    const data = (await resp.json()) as { errors?: Record<string, string> };
    return data.errors ?? {};
  }
}
