import React, { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { ChatThread, type ChatMessage } from "@misli/chat-ui";
import "@misli/chat-ui/styles.css";
import { AppViewState } from "../AppViewState";
import { noteActions } from "../actions/notes";
import { openInT3, setT3ThreadState, setT3ThreadTargetState } from "../procedures/t3";
import { t3ChatWsUrl } from "../config";
import { triage } from "../facade";
import { parseT3ThreadUri, t3ThreadWebUrl } from "../model/Note";
import { isSaveShortcut } from "../model/shortcuts";
import type { T3PendingRequest, T3ThreadLiveState } from "../services/T3Service";
import { CheckCircleIcon, ExternalLinkIcon, SnowflakeIcon } from "./Icons";

interface ChatWsFrame {
  type: "snapshot" | "update" | "closed" | "error";
  thread_id?: string;
  title?: string;
  state?: T3ThreadLiveState;
  is_running?: boolean;
  pending_request?: T3PendingRequest | null;
  messages?: ChatMessage[];
  message?: string;
  error?: string | null;
}

export function parseChatThreadIdFromLocation(loc: Location = window.location): string | null {
  const match = loc.pathname.match(/^\/chat(?:\/([^/]+))?\/?$/);
  if (!match) return null;
  if (match[1]) {
    try {
      const decoded = decodeURIComponent(match[1]).trim();
      if (decoded) return decoded;
    } catch {
      return match[1].trim() || null;
    }
  }
  const params = new URLSearchParams(loc.search);
  const queryThread = params.get("thread")?.trim();
  return queryThread || null;
}

function syncChatLocation(threadId: string | null): void {
  const nextPath = threadId ? `/chat/${encodeURIComponent(threadId)}` : "/chat";
  if (window.location.pathname !== nextPath || window.location.search) {
    window.history.replaceState(null, "", nextPath);
  }
}

export const ChatWindowApp: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const threadId = state.activeChatThreadId;
  const [reopenSeq, setReopenSeq] = useState(0);

  // Expose a fast thread-switch hook for the PySide6 QML desktop shell (avoids full page reload)
  useEffect(() => {
    window.__triageSetChatThread = (nextThreadId: string | null) => {
      const normalized = nextThreadId?.trim() || null;
      noteActions.setActiveChatThread(state, normalized);
      syncChatLocation(normalized);
      setReopenSeq((n) => n + 1);
      return true;
    };
    const onPopState = () => {
      noteActions.setActiveChatThread(state, parseChatThreadIdFromLocation());
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isSaveShortcut(e)) e.preventDefault();
    };
    window.addEventListener("popstate", onPopState);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      delete window.__triageSetChatThread;
      window.removeEventListener("popstate", onPopState);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [state]);

  useEffect(() => {
    if (!threadId) {
      document.title = "TriageTree Chat";
    }
  }, [threadId]);

  if (!threadId) {
    return (
      <main className="chat-window" aria-label="TriageTree Chat">
        <header className="chat-pane-header">
          <div className="chat-pane-heading">
            <div className="chat-pane-title-row">
              <span className="chat-pane-title">TriageTree Chat</span>
            </div>
          </div>
        </header>
        <div className="chat-pane-body">
          <div className="chat-pane-loading">
            No thread selected. Click an agent in TriageTree to open a chat here.
          </div>
        </div>
      </main>
    );
  }

  return <ChatWindowSession key={threadId} state={state} threadId={threadId} reopenSeq={reopenSeq} />;
});

interface ChatWindowSessionProps {
  state: AppViewState;
  threadId: string;
  reopenSeq: number;
}

const ChatWindowSession: React.FC<ChatWindowSessionProps> = observer(
  ({ state, threadId, reopenSeq }) => {
    const ctx = state.activeChatContext;

    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [streamState, setStreamState] = useState<T3ThreadLiveState | null>(null);
    const [streamReady, setStreamReady] = useState(false);
    const [loading, setLoading] = useState(() => state.t3Connected);
    const [error, setError] = useState<string | null>(() =>
      state.t3Connected ? null : "Disconnected from local T3 Code server — waiting to reconnect…"
    );
    const [actionBusy, setActionBusy] = useState(false);
    const [retrySeq, setRetrySeq] = useState(0);
    const lastReopenSeqRef = React.useRef(reopenSeq);

    // Reopening the same thread when its stream dropped should recover the connection
    useEffect(() => {
      if (reopenSeq === lastReopenSeqRef.current) return;
      lastReopenSeqRef.current = reopenSeq;
      if (state.t3Connected && !streamReady && !loading) {
        setRetrySeq((n) => n + 1);
      }
    }, [reopenSeq, state.t3Connected, streamReady, loading]);

    useEffect(() => {
      if (!state.t3Connected) {
        setStreamReady(false);
        setLoading(false);
        setError("Disconnected from local T3 Code server — waiting to reconnect…");
        return;
      }

      let cancelled = false;
      setStreamReady(false);
      setLoading(true);
      setError(null);

      const ws = new WebSocket(t3ChatWsUrl(threadId));

      ws.onmessage = (ev) => {
        if (cancelled || typeof ev.data !== "string") return;
        let frame: ChatWsFrame;
        try {
          frame = JSON.parse(ev.data) as ChatWsFrame;
        } catch {
          return;
        }
        if (frame.type === "snapshot" || frame.type === "update") {
          setLoading(false);
          setStreamReady(true);
          setError(null);
          if (Array.isArray(frame.messages)) {
            setMessages(frame.messages);
          }
          if (frame.state) {
            setStreamState(frame.state);
          }
        } else if (frame.type === "error") {
          setLoading(false);
          setStreamReady(false);
          setError(frame.message || "Could not open T3 chat stream");
        } else if (frame.type === "closed") {
          setLoading(false);
          setStreamReady(false);
          setError(frame.error || "T3 chat stream closed");
        }
      };

      ws.onerror = () => {
        if (!cancelled) {
          setLoading(false);
          setStreamReady(false);
          setError("Connection to T3 chat stream failed");
        }
      };

      ws.onclose = (ev) => {
        if (!cancelled && ev.code !== 1000 && ev.code !== 1005) {
          setLoading(false);
          setStreamReady(false);
          setError((prev) => prev || ev.reason || "T3 chat stream disconnected");
        }
      };

      return () => {
        cancelled = true;
        ws.close();
      };
    }, [threadId, state.t3Connected, retrySeq]);

    const storedAgent = state.agentsById.get(threadId) ?? null;
    const displayState = storedAgent?.displayState ?? streamState?.display_state ?? "regular";
    const isRunning =
      storedAgent !== null ? storedAgent.isRunning : Boolean(streamState?.is_running);
    const pendingReq =
      storedAgent !== null ? storedAgent.pendingRequest : (streamState?.pending_request ?? null);
    const title =
      (storedAgent?.rawName && storedAgent.rawName !== "New thread" ? storedAgent.rawName : "") ||
      (streamState?.title && streamState.title !== "New thread" ? streamState.title : "") ||
      ctx?.fallbackTitle ||
      storedAgent?.name ||
      streamState?.title ||
      `T3 ${threadId.slice(0, 8)}`;
    const chain = ctx ? ctx.chain : [];
    const webUrl = ctx?.url
      ? t3ThreadWebUrl(ctx.url, state.t3EnvironmentId)
      : state.t3EnvironmentId
        ? `https://app.t3.codes/threads/${encodeURIComponent(state.t3EnvironmentId)}/${encodeURIComponent(threadId)}`
        : null;

    useEffect(() => {
      document.title = `${title} — TriageTree Chat`;
    }, [title]);

    const handleReconnect = () => {
      if (state.t3Connected && !loading) {
        setRetrySeq((n) => n + 1);
      }
    };

    const runStateAction = async (
      action: "settle" | "unsettle" | "snooze" | "unsnooze" | "visit" | "mark_unread"
    ) => {
      if (actionBusy) return;
      setActionBusy(true);
      setError(null);
      try {
        await setT3ThreadState(threadId, action);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setActionBusy(false);
      }
    };

    const handleSend = async (text: string) => {
      setError(null);
      try {
        await triage.t3.sendPrompt(threadId, text);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        throw err;
      }
    };

    const handleCancel = async () => {
      setError(null);
      try {
        await triage.t3.cancelTurn(threadId);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    };

    const handlePermission = async (approved: boolean) => {
      if (!pendingReq || actionBusy) return;
      setActionBusy(true);
      setError(null);
      try {
        await triage.t3.resolvePermission(threadId, pendingReq.request_id, approved);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setActionBusy(false);
      }
    };

    const permissionBanner = pendingReq ? (
      <div className="chat-perm-banner">
        <div className="chat-perm-info">
          <span className="chat-perm-label">Approval needed</span>
          <span className="chat-perm-summary">{pendingReq.summary}</span>
        </div>
        <div className="chat-perm-actions">
          <button
            type="button"
            className="tandem-btn primary"
            disabled={actionBusy}
            onClick={() => void handlePermission(true)}
          >
            Approve
          </button>
          <button
            type="button"
            className="tandem-btn"
            disabled={actionBusy}
            onClick={() => void handlePermission(false)}
          >
            Decline
          </button>
        </div>
      </div>
    ) : undefined;

    return (
      <main className="chat-window" aria-label="TriageTree Chat">
        <header className="chat-pane-header">
          <div className="chat-pane-heading">
            {chain.length > 0 && (
              <div className="chat-pane-chain" title={chain.join(" › ")}>
                {chain.join(" › ")}
              </div>
            )}
            <div className="chat-pane-title-row">
              <span className="chat-pane-title" title={title}>
                {title}
              </span>
            </div>
          </div>

          <div className="chat-pane-controls">
            <button
              type="button"
              className={`chat-hdr-pill ${displayState === "frozen" ? "frozen" : ""}`}
              disabled={actionBusy || !state.t3Connected}
              title={
                displayState === "frozen"
                  ? "Frozen (snoozed) in T3 — click to unfreeze"
                  : "Freeze (snooze in T3)"
              }
              onClick={() =>
                void runStateAction(displayState === "frozen" ? "unsnooze" : "snooze")
              }
            >
              <SnowflakeIcon />
              <span>{displayState === "frozen" ? "Frozen" : "Freeze"}</span>
            </button>

            <button
              type="button"
              className={`chat-hdr-pill ${displayState === "settled" ? "settled" : ""}`}
              disabled={actionBusy || !state.t3Connected}
              title={
                displayState === "settled"
                  ? "Settled in T3 — click to unsettle"
                  : "Settle thread in T3"
              }
              onClick={() =>
                void runStateAction(displayState === "settled" ? "unsettle" : "settle")
              }
            >
              <CheckCircleIcon />
              <span>{displayState === "settled" ? "Settled" : "Settle"}</span>
            </button>

            {displayState === "done" ? (
              <button
                type="button"
                className="chat-hdr-pill unread"
                disabled={actionBusy}
                title="Unread in TriageTree — click to mark Read"
                onClick={() =>
                  void setT3ThreadTargetState(state, threadId, "regular")
                }
              >
                Mark read
              </button>
            ) : (
              <button
                type="button"
                className="chat-hdr-pill"
                disabled={actionBusy}
                title="Mark unread in TriageTree"
                onClick={() => void setT3ThreadTargetState(state, threadId, "done")}
              >
                Unread
              </button>
            )}

            <button
              type="button"
              className="chat-hdr-icon-btn"
              title="Open thread in T3 Code"
              onClick={() => {
                const ref = (ctx?.url ? parseT3ThreadUri(ctx.url) : null) ?? {
                  threadId,
                  environmentId: state.t3EnvironmentId,
                };
                void openInT3(state, ref, webUrl);
              }}
            >
              <ExternalLinkIcon />
            </button>
          </div>
        </header>

        {error && (
          <div className="chat-pane-error">
            <span className="chat-pane-error-text">{error}</span>
            {state.t3Connected && !streamReady && !loading && (
              <button type="button" className="chat-hdr-pill" onClick={handleReconnect}>
                Reconnect
              </button>
            )}
          </div>
        )}

        <div className="chat-pane-body">
          {loading && messages.length === 0 ? (
            <div className="chat-pane-loading">Loading T3 thread…</div>
          ) : (
            <ChatThread
              key={threadId}
              messages={messages}
              theme={state.themeResolvedMode}
              compact={false}
              autoScroll={true}
              isRunning={isRunning}
              showComposer={true}
              canPrompt={state.t3Connected && streamReady}
              canCancel={state.t3Connected && streamReady && isRunning}
              composerPlaceholder={
                state.t3Connected && streamReady
                  ? "Reply to T3 thread…"
                  : state.t3Connected
                    ? "Connecting to thread…"
                    : "T3 server offline"
              }
              emptyText={
                state.t3Connected ? "No messages in this thread yet." : "Not connected to T3."
              }
              beforeComposer={permissionBanner}
              onSend={handleSend}
              onCancel={handleCancel}
            />
          )}
        </div>
      </main>
    );
  }
);
