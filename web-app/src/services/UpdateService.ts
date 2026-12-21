import { useCallback, useEffect, useRef, useState } from "react";
import { SERVER_BASE_URL } from "../config";
import { readErrorDetail } from "./httpUtils";

export type UpdateState =
  | "checking"
  | "disabled"
  | "offline"
  | "up_to_date"
  | "update_available"
  | "restart_required"
  | "dirty"
  | "updating"
  | "error";

export interface UpdateStatusPayload {
  app: string;
  state: UpdateState;
  channel: string;
  running_version: string;
  running_commit: string;
  running_short_commit: string;
  latest_version: string;
  latest_commit: string;
  latest_short_commit: string;
  local_commit: string;
  branch: string;
  ahead: number;
  behind: number;
  dirty: boolean;
  commit_summary: string;
  apply_url: string;
  download_url: string;
  can_apply: boolean;
  updating: boolean;
  message: string;
  error: string;
  checked_at: string;
  update_url: string;
}

export async function fetchUpdateStatus(refresh = false): Promise<UpdateStatusPayload> {
  const qs = refresh ? "?refresh=true" : "";
  const resp = await fetch(`${SERVER_BASE_URL}/api/update/status${qs}`, {
    method: "GET",
    cache: "no-store",
  });
  if (!resp.ok) {
    throw new Error(await readErrorDetail(resp));
  }
  return (await resp.json()) as UpdateStatusPayload;
}

export async function applyAppUpdate(allowDirty = false): Promise<{ ok: boolean; status?: string }> {
  const resp = await fetch(`${SERVER_BASE_URL}/api/update/apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ allow_dirty: allowDirty }),
  });
  if (!resp.ok) {
    throw new Error(await readErrorDetail(resp));
  }
  return (await resp.json()) as { ok: boolean; status?: string };
}

export interface UpdateController {
  status: UpdateStatusPayload | null;
  checking: boolean;
  restarting: boolean;
  actionError: string | null;
  checkNow: () => Promise<void>;
  applyUpdate: (allowDirty?: boolean) => Promise<void>;
}

const NORMAL_POLL_MS = 20_000;
const ACTIVE_POLL_MS = 1_500;

export function useAppUpdateStatus(): UpdateController {
  const [status, setStatus] = useState<UpdateStatusPayload | null>(null);
  const [checking, setChecking] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const restartingRef = useRef(false);
  const prevCommitRef = useRef<string>("");
  const sawOfflineDuringRestartRef = useRef(false);

  const pollOnce = useCallback(async (refresh = false) => {
    try {
      const next = await fetchUpdateStatus(refresh);
      setStatus(next);

      if (restartingRef.current) {
        const commitChanged =
          Boolean(prevCommitRef.current) &&
          Boolean(next.running_commit) &&
          next.running_commit !== prevCommitRef.current;
        const settledAfterBounce =
          sawOfflineDuringRestartRef.current &&
          !next.updating &&
          next.state !== "updating";
        const deployFailed =
          !next.updating &&
          next.state === "error" &&
          Boolean(next.error);

        if (deployFailed) {
          restartingRef.current = false;
          sawOfflineDuringRestartRef.current = false;
          setRestarting(false);
          setActionError(next.error);
        } else if (commitChanged || settledAfterBounce) {
          window.location.reload();
        }
      }
    } catch {
      if (restartingRef.current) {
        sawOfflineDuringRestartRef.current = true;
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const tick = async () => {
      if (cancelled) return;
      await pollOnce(false);
      if (cancelled) return;
      const fast = restartingRef.current || status?.updating;
      timer = window.setTimeout(tick, fast ? ACTIVE_POLL_MS : NORMAL_POLL_MS);
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [pollOnce, status?.updating]);

  const checkNow = useCallback(async () => {
    setChecking(true);
    setActionError(null);
    try {
      await pollOnce(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, [pollOnce]);

  const applyUpdate = useCallback(
    async (allowDirty = false) => {
      setActionError(null);
      prevCommitRef.current = status?.running_commit ?? "";
      sawOfflineDuringRestartRef.current = false;
      restartingRef.current = true;
      setRestarting(true);
      try {
        await applyAppUpdate(allowDirty);
        await pollOnce(false);
      } catch (err) {
        restartingRef.current = false;
        sawOfflineDuringRestartRef.current = false;
        setRestarting(false);
        setActionError(err instanceof Error ? err.message : String(err));
      }
    },
    [pollOnce, status?.running_commit]
  );

  return {
    status,
    checking,
    restarting,
    actionError,
    checkNow,
    applyUpdate,
  };
}
