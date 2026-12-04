import { SERVER_BASE_URL } from "../config";

export type LocalDocOpenMode = "gr" | "vscode";

export interface OpenLocalDocResult {
  ok: boolean;
  opened_via: "guided-review" | "vscode" | "vscode-fallback";
  path: string;
  session?: string | null;
  focused?: boolean;
  fallback_reason?: string | null;
}

export interface PickLocalFileResult {
  cancelled: boolean;
  path: string | null;
  uri: string | null;
}

export interface DeleteLocalDocResult {
  ok: boolean;
  deleted: boolean;
  path: string;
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

/** Client for local plan & Guided Review document actions (VS Code/GR open + Qt file picker). */
export class DocsService {
  async openLocalDoc(
    uri: string,
    mode: LocalDocOpenMode = "gr"
  ): Promise<OpenLocalDocResult> {
    const resp = await fetch(`${SERVER_BASE_URL}/api/docs/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uri, mode }),
    });
    if (!resp.ok) {
      if (resp.status === 404 || resp.status === 405) {
        const detail = await readErrorDetail(resp);
        if (resp.status === 405 || /^not found$/i.test(detail)) {
          throw new Error("Restart the triage-tree server to enable opening local documents.");
        }
        throw new Error(detail);
      }
      throw new Error(await readErrorDetail(resp));
    }
    return (await resp.json()) as OpenLocalDocResult;
  }

  async pickLocalFile(startDir?: string): Promise<PickLocalFileResult> {
    const body = startDir ? { start_dir: startDir } : {};
    const resp = await fetch(`${SERVER_BASE_URL}/api/docs/pick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      if (resp.status === 404 || resp.status === 405) {
        throw new Error("Restart the triage-tree server to enable the file picker.");
      }
      throw new Error(await readErrorDetail(resp));
    }
    return (await resp.json()) as PickLocalFileResult;
  }

  async deleteLocalDoc(uri: string): Promise<DeleteLocalDocResult> {
    const resp = await fetch(`${SERVER_BASE_URL}/api/docs/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uri }),
    });
    if (!resp.ok) {
      if (resp.status === 404 || resp.status === 405) {
        const detail = await readErrorDetail(resp);
        if (resp.status === 405 || /^not found$/i.test(detail)) {
          throw new Error("Restart the triage-tree server to enable deleting local files.");
        }
        throw new Error(detail);
      }
      throw new Error(await readErrorDetail(resp));
    }
    return (await resp.json()) as DeleteLocalDocResult;
  }
}
