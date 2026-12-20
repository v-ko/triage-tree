import React from "react";
import { observer } from "mobx-react-lite";
import type { AgentViewState, AppViewState, TreeNodeViewState } from "../../AppViewState";
import { noteActions } from "../../actions/notes";
import {
  openInT3,
  openT3Chat,
  openThread,
  renameT3Agent,
  setT3ThreadTargetState,
} from "../../procedures/t3";
import { AgentChatPill } from "../AgentChatPill";
import { AgentDispatchButton } from "../AgentDispatchButton";

export interface DetailAssigneeSectionProps {
  state: AppViewState;
  item: TreeNodeViewState;
}

export const DetailAssigneeSection: React.FC<DetailAssigneeSectionProps> = observer(
  ({ state, item }) => {
    const isStoredFolder = item.nodeKind === "folder";
    const isStoredIssue = item.nodeKind === "issue";
    const nodeAgents = state.getAgentsForNode(item.id);
    const primaryAgent = isStoredIssue ? (nodeAgents[0] ?? null) : null;

    const renderAgentRow = (ag: AgentViewState, showDispatch: boolean) => {
      const isLocalT3 = ag.isLocalT3(state.t3EnvironmentId);
      const webUrl = ag.webUrl(state.t3EnvironmentId);
      return (
        <div key={ag.id} style={{ marginTop: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <AgentChatPill
              title={ag.name}
              tooltip={ag.uri}
              displayState={ag.displayState}
              isLocalT3={isLocalT3}
              isArchived={ag.archived}
              activeChatTarget={isLocalT3 ? state.activeChatTargetForThread(ag.id) : null}
              contextUsedTokens={ag.contextUsedTokens}
              contextMaxTokens={ag.contextMaxTokens}
              snoozedUntil={ag.snoozedUntil}
              connected={state.t3Connected}
              fillWidth
              onOpen={(e) => {
                e.stopPropagation();
                void openThread(state, ag.t3Ref, webUrl);
              }}
              altOpenLabel={
                state.threadOpenTarget === "t3"
                  ? "Open in Vii"
                  : "Open in T3 Code"
              }
              onOpenAlt={
                isLocalT3
                  ? () => {
                      if (state.threadOpenTarget === "t3") {
                        void openT3Chat(state, ag.id);
                      } else {
                        void openInT3(state, ag.t3Ref, webUrl);
                      }
                    }
                  : undefined
              }
              onSelectState={
                isLocalT3
                  ? (target, opts) =>
                      void setT3ThreadTargetState(state, ag.id, target, opts).catch(() => {})
                  : undefined
              }
              onRename={
                isLocalT3
                  ? async (opts) => {
                      await renameT3Agent(ag.id, opts);
                    }
                  : undefined
              }
              onUnassign={() => noteActions.unparkAgent(state, ag.id)}
              unassignLabel={isStoredFolder ? "Move to Buffer" : "Unassign"}
            />
            {showDispatch &&
              !ag.archived &&
              !ag.pendingDispatch &&
              isLocalT3 &&
              item.nodeKind === "issue" && (
                <AgentDispatchButton
                  state={state}
                  item={item}
                  agentId={ag.id}
                  pendingDispatch={false}
                />
              )}
          </div>
          {showDispatch &&
            !ag.archived &&
            ag.pendingDispatch &&
            isLocalT3 &&
            item.nodeKind === "issue" && (
              <div style={{ marginTop: 6 }}>
                <AgentDispatchButton
                  state={state}
                  item={item}
                  agentId={ag.id}
                  pendingDispatch={true}
                />
              </div>
            )}
        </div>
      );
    };

    if (isStoredFolder) {
      return (
        <div>
          <span className="detail-label">Lobby Agents ({nodeAgents.length})</span>
          {nodeAgents.length > 0 ? (
            nodeAgents.map((ag) => renderAgentRow(ag, false))
          ) : (
            <div style={{ fontSize: 12, color: "var(--text-faded)", marginTop: 4 }}>
              No agents parked in this folder lobby. Drag agents here or archive an issue inside
              this folder to park its agent here.
            </div>
          )}
        </div>
      );
    }

    return (
      <div>
        <span className="detail-label">Assignee</span>
        {primaryAgent ? (
          renderAgentRow(primaryAgent, true)
        ) : item.isAssigneeSelf ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
            <AgentChatPill
              title={state.selfName || "Me"}
              tooltip={`${state.selfName || "Me"} — right-click for options`}
              displayState="regular"
              isLocalT3={false}
              isHuman
              connected={state.t3Connected}
              fillWidth
              onOpen={(e) => e.stopPropagation()}
              onRename={(opts) => {
                if (opts.title) noteActions.setSelfName(state, opts.title);
              }}
              onUnassign={() => noteActions.unassignItem(state, item.id, false)}
              unassignLabel="Unassign"
            />
          </div>
        ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
            <span style={{ fontSize: 12, color: "var(--text-faded)" }}>
              {item.isArchivedSelf && item.lastAssigneeName
                ? `Previously: ${item.lastAssigneeName}`
                : "Unassigned"}
            </span>
            <button
              type="button"
              className="detail-chip"
              onClick={() => noteActions.assignSelfToItem(state, item.id)}
            >
              Assign to {state.selfName}
            </button>
          </div>
        )}
      </div>
    );
  }
);
