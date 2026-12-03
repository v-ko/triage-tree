import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, TaskItemViewState } from "../AppViewState";
import {
  type AgentDispatchKind,
  defaultDispatchKindForItem,
  noteActions,
} from "../actions/notes";

const DISPATCH_META: Record<
  AgentDispatchKind,
  {
    shortLabel: string;
    menuLabel: string;
    hint: string;
  }
> = {
  implement: {
    shortLabel: "Implement",
    menuLabel: "Start implementation",
    hint: "Ask agent to implement this issue",
  },
  review: {
    shortLabel: "Review",
    menuLabel: "Start review",
    hint: "Ask agent to review the completed work",
  },
  test: {
    shortLabel: "Test",
    menuLabel: "Test implementation",
    hint: "Ask agent to test and verify the completed work",
  },
  assess: {
    shortLabel: "Assess",
    menuLabel: "Assess issue",
    hint: "Ask agent to assess context and clarify open questions",
  },
  plan: {
    shortLabel: "Plan",
    menuLabel: "Triage & plan",
    hint: "Ask agent to inspect context and propose a plan",
  },
  continue: {
    shortLabel: "Continue",
    menuLabel: "Continue work",
    hint: "Ask agent to pick up remaining work",
  },
  "next-step": {
    shortLabel: "Next step",
    menuLabel: "Offer next step",
    hint: "Ask agent to take or propose the next step",
  },
};

export const AgentDispatchButton: React.FC<{
  state: AppViewState;
  item: TaskItemViewState;
  agentId: string;
  pendingDispatch: boolean;
}> = observer(({ state, item, agentId, pendingDispatch }) => {
  const [busy, setBusy] = useState(false);

  const defaultKind = defaultDispatchKindForItem({
    isDone: item.isDone,
    isReviewNeeded: item.isReviewNeeded,
    isTestingNeeded: item.isTestingNeeded,
    isReady: item.isReady,
    isInProgressExplicit: item.isInProgressExplicit,
    isFrozen: item.isFrozenSelf,
    isRejected: item.isRejected,
  });

  if (!defaultKind) {
    return null;
  }

  const primary = DISPATCH_META[defaultKind];

  if (!pendingDispatch) {
    return (
      <button
        type="button"
        className="agent-dispatch-restore"
        draggable={false}
        title={`Show next action (${primary.shortLabel})`}
        aria-label={`Show next action (${primary.shortLabel})`}
        onClick={(e) => {
          e.stopPropagation();
          noteActions.restoreAgentPending(state, agentId);
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onDragStart={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <span className="agent-dispatch-play" aria-hidden="true">
          ▶
        </span>
      </button>
    );
  }

  const send = async () => {
    if (busy || !state.t3Connected) return;
    setBusy(true);
    try {
      await noteActions.dispatchAssignedAgent(state, item.id, defaultKind);
    } catch (err) {
      console.error("Failed to dispatch agent prompt:", err);
    } finally {
      setBusy(false);
    }
  };

  const disabled = busy || !state.t3Connected;

  return (
    <div
      className={`agent-dispatch-split kind-${defaultKind}`}
      draggable={false}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button
        type="button"
        className="agent-dispatch-main"
        disabled={disabled}
        title={
          state.t3Connected
            ? `${primary.menuLabel} — ${primary.hint}`
            : "Not connected to local T3 Code server"
        }
        onClick={() => void send()}
      >
        <span className="agent-dispatch-play" aria-hidden="true">
          ▶
        </span>
        <span>{busy ? "Sending…" : primary.shortLabel}</span>
      </button>
      <button
        type="button"
        className="agent-dispatch-dismiss"
        disabled={busy}
        title="Hide next action suggestion"
        aria-label="Hide next action suggestion"
        onClick={() => noteActions.dismissAgentPending(state, agentId)}
      >
        ×
      </button>
    </div>
  );
});
