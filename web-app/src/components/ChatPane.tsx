import React, { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { ChatThread, type ChatMessage } from "@misli/chat-ui";
import "@misli/chat-ui/styles.css";
import { AppViewState } from "../AppViewState";
import { noteActions } from "../actions/notes";
import { t3ChatWsUrl } from "../config";
import { triage } from "../facade";
import { parseT3ThreadUri, t3ThreadWebUrl } from "../model/Note";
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

export const ChatPane: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const threadId = state.activeChatThreadId;
  const ctx = state.activeChatContext;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamState, setStreamState] = useState<T3ThreadLiveState | null>(null);
  const [streamReady, setStreamReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  useEffect(() => {
    if (!threadId) {
      setMessages([]);
      setStreamState(null);
      setStreamReady(false);
      setLoading(false);
      setError(null);
      return;
    }

    if (!state.t3Connected) {
      setStreamReady(false);
      setLoading(false);
      setError("Disconnected from local T3 Code server — waiting to reconnect…");
      return;
    }

    let cancelled = false;
    setMessages([]);
    setStreamState(null);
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
        if (frame.error) setError(frame.error);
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
  }, [threadId, state.t3Connected]);

  if (!threadId) return null;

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

  const runStateAction = async (
    action: "settle" | "unsettle" | "snooze" | "unsnooze" | "visit" | "mark_unread"
  ) => {
    if (actionBusy) return;
    setActionBusy(true);
    setError(null);
    try {
      await noteActions.setT3ThreadState(threadId, action);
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
    <section
      className="chat-pane"
      style={{ width: `${state.chatWidth}px` }}
      aria-label="T3 Chat"
    >
      <div className="chat-pane-header">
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
              onClick={() => void noteActions.setT3ThreadTargetState(state, threadId, "regular")}
            >
              Mark read
            </button>
          ) : (
            <button
              type="button"
              className="chat-hdr-pill"
              disabled={actionBusy}
              title="Mark unread in TriageTree"
              onClick={() => void noteActions.setT3ThreadTargetState(state, threadId, "done")}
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
              void noteActions.openInT3(state, ref, webUrl);
            }}
          >
            <ExternalLinkIcon />
          </button>

          <button
            type="button"
            className="panel-close-btn"
            title="Close chat pane (Esc)"
            onClick={() => noteActions.closeChat(state)}
          >
            ×
          </button>
        </div>
      </div>

      {error && <div className="chat-pane-error">{error}</div>}

      <div className="chat-pane-body">
        {loading && messages.length === 0 ? (
          <div className="chat-pane-loading">Loading T3 thread…</div>
        ) : (
          <ChatThread
            messages={messages}
            theme="light"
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
    </section>
  );
});
