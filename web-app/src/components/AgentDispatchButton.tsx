import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, TaskItemViewState } from "../AppViewState";
import {
  type AgentDispatchKind,
  defaultDispatchKindForItem,
  noteActions,
} from "../actions/notes";
import { dispatchAssignedAgent } from "../procedures/t3";
import { triage } from "../facade";
import { isAgentWorktreeCompatible, isLockRespectingAction } from "../model/Worktree";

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
    shortLabel: "Guided review",
    menuLabel: "Start Guided Review",
    hint: "Ask agent to create/open a Guided Review doc, link it to this issue, and attach to the GR session",
  },
  qa: {
    shortLabel: "QA",
    menuLabel: "QA implementation",
    hint: "Ask agent to QA and verify the completed work",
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

  const queuedInfo = state.getQueuedActionForIssue(item.id);
  if (queuedInfo) {
    const qKind = (queuedInfo.entry.actionKind as AgentDispatchKind) || "implement";
    const qLabel = DISPATCH_META[qKind]?.shortLabel ?? queuedInfo.entry.actionKind;
    const slotLabel = queuedInfo.slot?.label ?? "main";
    const holderId = queuedInfo.slot?.activeIssueId;
    const holderPrivate = Boolean(
      holderId && state.hidePrivate && state.isEffectivelyPrivate(holderId)
    );
    const holderTitle = holderId
      ? holderPrivate
        ? "Private issue"
        : state.getTreeNode(holderId)?.title || holderId
      : "";

    const cancelQueued = async () => {
      if (busy) return;
      setBusy(true);
      try {
        await triage.worktrees.cancelQueuedAction(queuedInfo.entry.slotId, queuedInfo.entry.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        noteActions.setStatusBanner(state, { kind: "error", message: msg }, 5000);
      } finally {
        setBusy(false);
      }
    };

    const forceRunNow = async () => {
      if (busy || !state.t3Connected) return;
      setBusy(true);
      try {
        await dispatchAssignedAgent(state, item.id, qKind, { force: true });
      } catch {
        // Error banner already shown by action
      } finally {
        setBusy(false);
      }
    };

    return (
      <div
        className={`agent-dispatch-split is-queued kind-${qKind}`}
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
          disabled={busy}
          title={
            holderTitle
              ? `Queued #${queuedInfo.position} on ${slotLabel} (waiting for "${holderTitle}") — Shift+click to run now`
              : `Queued #${queuedInfo.position} on ${slotLabel} — Shift+click to run now`
          }
          onClick={(e) => {
            if (e.shiftKey) void forceRunNow();
          }}
        >
          <span className="agent-dispatch-queue-pos">#{queuedInfo.position}</span>
          <span>Queued · {qLabel}</span>
        </button>
        <button
          type="button"
          className="agent-dispatch-dismiss"
          disabled={busy}
          title="Remove from worktree queue"
          aria-label="Remove from worktree queue"
          onClick={() => void cancelQueued()}
        >
          ×
        </button>
      </div>
    );
  }

  const defaultKind = defaultDispatchKindForItem({
    isDone: item.isDone,
    isReviewNeeded: item.isReviewNeeded,
    isQaNeeded: item.isQaNeeded,
    isReady: item.isReady,
    isInProgressExplicit: item.isInProgressExplicit,
    isFrozen: item.isFrozenSelf,
    isRejected: item.isRejected,
  });

  if (!defaultKind) {
    return null;
  }

  const primary = DISPATCH_META[defaultKind];
  const slot = state.getEffectiveWorktreeSlotForIssue(item.id);
  const lockedByOther = Boolean(
    (slot?.activeIssueId && slot.activeIssueId !== item.id) || slot?.externalLockOwner
  );
  const hasQueueAhead = Boolean(
    slot &&
      state
        .getQueuedActionsForSlot(slot.id)
        .some((qa) => qa.issueId !== item.id)
  );
  const holderPrivate = Boolean(
    lockedByOther &&
      slot?.activeIssueId &&
      state.hidePrivate &&
      state.isEffectivelyPrivate(slot.activeIssueId)
  );
  const holderTitle =
    lockedByOther && slot?.activeIssueId
      ? holderPrivate
        ? "Private issue"
        : state.getTreeNode(slot.activeIssueId)?.title || slot.activeIssueId
      : slot?.externalLockOwner
        ? `external (${slot.externalLockOwner})`
        : "";
  const willQueue = (lockedByOther || hasQueueAhead) && isLockRespectingAction(defaultKind);
  const behindBlocked = Boolean(
    defaultKind === "implement" && slot && slot.behindCount > 0 && !willQueue
  );

  const agent = state.agentsById.get(agentId) ?? null;
  const ws = slot ? state.getProjectWorkspace(slot.projectId) : null;
  const projectFolder = slot ? state.foldersById.get(slot.projectId) : null;
  const agentMismatch = Boolean(
    slot &&
      agent &&
      !isAgentWorktreeCompatible({
        agentWorktreePath: agent.worktreePath,
        slotWorktreePath: slot.worktreePath,
        slotIsPrimary: slot.isPrimary,
        repoPath: ws?.repoPath ?? null,
        agentT3ProjectId: agent.t3ProjectId,
        projectT3ProjectId: projectFolder?.t3ProjectId || null,
      })
  );

  if (!pendingDispatch) {
    return (
      <button
        type="button"
        className={`agent-dispatch-restore ${willQueue ? "will-queue" : ""}`}
        draggable={false}
        title={`Show next action (${willQueue ? `Queue ${primary.shortLabel}` : primary.shortLabel})`}
        aria-label={`Show next action (${willQueue ? `Queue ${primary.shortLabel}` : primary.shortLabel})`}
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

  const send = async (force: boolean) => {
    if (busy || (!willQueue && !state.t3Connected)) return;
    setBusy(true);
    try {
      await dispatchAssignedAgent(state, item.id, defaultKind, { force });
    } catch (err) {
      console.error("Failed to dispatch agent prompt:", err);
    } finally {
      setBusy(false);
    }
  };

  const disabled = busy || (!willQueue && !state.t3Connected);
  const actionLabel = busy
    ? willQueue
      ? "Queuing…"
      : "Sending…"
    : willQueue
      ? `Queue ${primary.shortLabel}`
      : behindBlocked && slot
        ? `↓${slot.behindCount} · ${primary.shortLabel}`
        : primary.shortLabel;

  const tooltipParts: string[] = [];
  if (!willQueue && !state.t3Connected) {
    tooltipParts.push("Not connected to local T3 Code server");
  } else if (willQueue) {
    tooltipParts.push(
      `Worktree "${slot?.label ?? "main"}" is locked by "${holderTitle}" — click to queue ${primary.shortLabel} (Shift+click to run now)`
    );
  } else if (behindBlocked && slot) {
    tooltipParts.push(
      `Blocked: worktree "${slot.label}" is ↓${slot.behindCount} commit(s) behind ${slot.upstream || "upstream"} — right-click the worktree badge to Git Pull first (Shift+click to override)`
    );
  } else if (lockedByOther) {
    tooltipParts.push(
      `${primary.menuLabel} — worktree "${slot?.label ?? "main"}" is locked by "${holderTitle}" (read-only reminder will be included)`
    );
  } else {
    tooltipParts.push(`${primary.menuLabel} — ${primary.hint}`);
  }
  if (agentMismatch) {
    const agLabel = agent?.branch || agent?.worktreePath || "main";
    tooltipParts.push(
      `⚠ Worktree mismatch: agent is on "${agLabel}", issue targets "${slot?.label ?? "main"}" (Shift+click to override)`
    );
  }

  return (
    <div
      className={[
        "agent-dispatch-split",
        `kind-${defaultKind}`,
        willQueue ? "will-queue" : "",
        behindBlocked ? "is-behind-blocked" : "",
        agentMismatch ? "has-mismatch" : "",
      ]
        .filter(Boolean)
        .join(" ")}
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
        title={tooltipParts.join("\n")}
        onClick={(e) => void send(Boolean(e.shiftKey))}
      >
        <span className="agent-dispatch-play" aria-hidden="true">
          {agentMismatch ? "⚠" : willQueue ? "+" : "▶"}
        </span>
        <span>{actionLabel}</span>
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
