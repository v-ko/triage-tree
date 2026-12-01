import React, { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { AgentViewState, AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { noteActions } from "../actions/notes";
import { triage } from "../facade";
import { BUFFER_ROOT_ID, type IssueStatus, type ItemKind } from "../model/TaskItem";
import { AgentChatPill } from "./AgentChatPill";
import { AgentDispatchButton } from "./AgentDispatchButton";
import { DurationControl } from "./DurationControl";
import { PeriodicControl } from "./PeriodicControl";

export const DetailPane: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const [metaKey, setMetaKey] = useState("");
  const [metaVal, setMetaVal] = useState("");
  const [attachUri, setAttachUri] = useState("");
  const [attachTitle, setAttachTitle] = useState("");
  const [blockerQuery, setBlockerQuery] = useState("");

  useEffect(() => {
    setBlockerQuery("");
    setAttachUri("");
    setAttachTitle("");
  }, [state.detailId]);

  const item = state.detailItem;
  if (!item) return null;

  const isFolder = item.nodeKind === "folder";
  const isProject = isFolder && item.isProject;
  const isNote = item.nodeKind === "note";
  const isIssue = item.nodeKind === "issue";
  const uiKind: ItemKind | "project" = isProject ? "project" : item.nodeKind;

  const extraMeta = Object.entries(item.metadata);

  const isVisibleDep = (id: string) => !(state.hidePrivate && state.isEffectivelyPrivate(id));
  const blockerIds = state.getDependsOnIds(item.id).filter(isVisibleDep);
  const allItems = Array.from(state.treeNodesById.values()).filter((cand) => isVisibleDep(cand.id));

  const blockerCandidates = blockerQuery.trim()
    ? allItems
        .filter(
          (cand) =>
            cand.id !== item.id &&
            !blockerIds.includes(cand.id) &&
            !triage.storage.store.wouldCreateDepCycle(item.id, cand.id) &&
            cand.title.toLowerCase().includes(blockerQuery.trim().toLowerCase())
        )
        .slice(0, 6)
    : [];

  const addMeta = () => {
    if (!metaKey.trim()) return;
    treeActions.setMetaEntry(state, item.id, metaKey, metaVal);
    setMetaKey("");
    setMetaVal("");
  };

  const addAttachment = () => {
    const uri = attachUri.trim();
    if (!uri) return;
    noteActions.addNote(state, item.id, uri, attachTitle.trim());
    setAttachUri("");
    setAttachTitle("");
  };

  const attachedNotes = state.attachmentNotesByParentId.get(item.id) || [];
  const nodeAgents = state.getAgentsForNode(item.id);
  const primaryAgent = isIssue ? (nodeAgents[0] ?? null) : null;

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
            isActiveChat={isLocalT3 && state.activeChatThreadId === ag.id}
            isArchived={ag.archived}
            snoozedUntil={ag.snoozedUntil}
            connected={state.t3Connected}
            fillWidth
            onOpen={(e) => {
              e.stopPropagation();
              void noteActions.openInT3(state, ag.t3Ref, webUrl);
            }}
            onOpenHere={isLocalT3 ? () => noteActions.openT3Chat(state, ag.id) : undefined}
            onSelectState={
              isLocalT3
                ? (target, opts) =>
                    void noteActions
                      .setT3ThreadTargetState(state, ag.id, target, opts)
                      .catch(() => {})
                : undefined
            }
            onRename={
              isLocalT3
                ? async (opts) => {
                    await noteActions.renameT3Agent(ag.id, opts);
                  }
                : undefined
            }
          />
          <button
            type="button"
            className="detail-chip"
            title={isFolder ? "Move to Buffer" : "Unassign"}
            onClick={() => noteActions.unparkAgent(state, ag.id)}
          >
            ×
          </button>
        </div>
        {showDispatch && ag.pendingDispatch && isLocalT3 && item.nodeKind === "issue" && (
          <div style={{ marginTop: 6 }}>
            <AgentDispatchButton state={state} item={item} agentId={ag.id} />
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="detail-pane" aria-label="Item properties">
      <div className="detail-header">
        <span className="detail-header-title">
          {isProject ? "Project" : isFolder ? "Folder" : isNote ? "Note" : "Issue"}
        </span>
        <div className="spacer" />
        <button
          className="panel-close-btn"
          type="button"
          title="Close panel (Esc)"
          onClick={() => treeActions.closeDetail(state)}
        >
          ×
        </button>
      </div>

      <div className="detail-body">
        <div>
          <label className="detail-label" htmlFor="detailTitle">
            Title
          </label>
          <input
            id="detailTitle"
            className="detail-title-input"
            type="text"
            value={item.title}
            placeholder={isProject ? "Project title…" : isFolder ? "Folder title…" : "Item title…"}
            onChange={(e) => treeActions.renameItem(state, item.id, e.target.value)}
          />
        </div>

        <div>
          <label className="detail-label" htmlFor="detailNotes">
            Description
          </label>
          <textarea
            id="detailNotes"
            className="detail-notes"
            value={item.description}
            placeholder="Notes, links, context…"
            onChange={(e) => treeActions.updateDescription(state, item.id, e.target.value)}
          />
        </div>

        {/* Folder Lobby Agents (0..N) */}
        {isFolder && (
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
        )}

        {/* Issue / Note Assignee */}
        {!isFolder && (
          <div>
            <span className="detail-label">Assignee</span>
            {primaryAgent ? (
              renderAgentRow(primaryAgent, true)
            ) : item.isAssigneeSelf ? (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
                <AgentChatPill
                  title={state.selfName || "Me"}
                  tooltip={`${state.selfName || "Me"} — right-click to rename`}
                  displayState="regular"
                  isLocalT3={false}
                  isHuman
                  isActiveChat={false}
                  connected={state.t3Connected}
                  fillWidth
                  onOpen={(e) => e.stopPropagation()}
                  onRename={(opts) => {
                    if (opts.title) noteActions.setSelfName(state, opts.title);
                  }}
                />
                <button
                  type="button"
                  className="detail-chip"
                  title="Unassign"
                  onClick={() => noteActions.unassignItem(state, item.id, false)}
                >
                  ×
                </button>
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
        )}

        <div className="detail-importance-row">
          <span className="detail-label">Importance</span>
          <input
            type="range"
            className="detail-importance-slider"
            min={0}
            max={10}
            step={0.1}
            value={item.importance}
            onChange={(e) => treeActions.setImportance(state, item.id, Number(e.target.value))}
          />
          <span className="detail-importance-val">
            {item.importance > 0 ? item.importance.toFixed(1) : "—"}
          </span>
        </div>

        {!isFolder && (
          <PeriodicControl
            period={item.periodSpec}
            periodDays={item.periodDays}
            nextDue={item.nextDue}
            lastDone={item.lastDone}
            isDue={item.isPeriodicDue}
            onCommit={(period, nextDue, periodDays) =>
              treeActions.setPeriodicState(state, item.id, period, nextDue, periodDays)
            }
            onCompleteOccurrence={() => treeActions.completePeriodicOccurrence(state, item.id)}
          />
        )}

        <DurationControl
          kind="freeze"
          label="Freeze"
          enabled={item.isFrozenSelf}
          until={item.frozenUntil}
          allowIndefinite={true}
          onCommit={(enabled, until) =>
            treeActions.setFreezeState(state, item.id, enabled, until)
          }
        />

        {/* Dependencies */}
        <div className="detail-deps-card">
          <div className="detail-deps-section">
            <div className="detail-deps-head">
              <span className="detail-deps-title blocker">
                Depends on ({blockerIds.length})
              </span>
              <button
                type="button"
                className={`detail-chip ${
                  state.linkingDep?.itemId === item.id && state.linkingDep.mode === "depends-on"
                    ? "active-red"
                    : ""
                }`}
                onClick={() => {
                  if (
                    state.linkingDep?.itemId === item.id &&
                    state.linkingDep.mode === "depends-on"
                  ) {
                    treeActions.cancelLinkingDep(state);
                  } else {
                    treeActions.startLinkingDep(state, item.id, "depends-on");
                  }
                }}
              >
                Pick in tree
              </button>
            </div>
            {blockerIds.length > 0 && (
              <div className="dep-chip-list">
                {blockerIds.map((depId) => {
                  const dep = state.getTreeNode(depId);
                  if (!dep) return null;
                  return (
                    <div
                      key={depId}
                      className={`dep-chip blocker ${dep.isDone ? "done" : ""}`}
                      onMouseEnter={() => treeActions.setHoveredDepId(state, depId)}
                      onMouseLeave={() => treeActions.setHoveredDepId(state, null)}
                    >
                      <button
                        type="button"
                        className="dep-chip-jump"
                        title="Jump to item"
                        onClick={() => treeActions.jumpToItem(state, depId)}
                      >
                        <span className="dep-chip-arrow">←</span>
                        <span className="dep-chip-title">{dep.title}</span>
                        {dep.parentId === BUFFER_ROOT_ID && (
                          <span className="dep-chip-tag">buffer</span>
                        )}
                        {dep.isDone && <span className="dep-chip-tag">done</span>}
                      </button>
                      <button
                        type="button"
                        className="dep-chip-del"
                        title="Remove dependency"
                        onClick={() => treeActions.removeDependency(state, item.id, depId)}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="dep-search-wrap">
              <input
                type="text"
                className="dep-search-input"
                value={blockerQuery}
                placeholder="Search item or folder this depends on…"
                onChange={(e) => setBlockerQuery(e.target.value)}
              />
              {blockerCandidates.length > 0 && (
                <div className="dep-search-results">
                  {blockerCandidates.map((cand) => (
                    <button
                      key={cand.id}
                      type="button"
                      className="dep-search-option"
                      onClick={() => {
                        treeActions.addDependency(state, item.id, cand.id);
                        setBlockerQuery("");
                      }}
                    >
                      <span>{cand.title}</span>
                      {cand.parentId === BUFFER_ROOT_ID && (
                        <span className="dep-chip-tag">buffer</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        <div>
          <span className="detail-label">Metadata</span>
          <div className="detail-meta-list">
            {extraMeta.map(([k, v]) => (
              <div key={k} className="detail-meta-row">
                <span className="detail-meta-key">{k}</span>
                <span className="detail-meta-val">{v}</span>
                <button
                  type="button"
                  className="detail-meta-del"
                  onClick={() => treeActions.deleteMetaEntry(state, item.id, k)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <div className="detail-meta-add">
            <input
              type="text"
              value={metaKey}
              placeholder="key (e.g. repo)"
              onChange={(e) => setMetaKey(e.target.value)}
            />
            <input
              type="text"
              value={metaVal}
              placeholder="value"
              onChange={(e) => setMetaVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addMeta();
                }
              }}
            />
            <button className="detail-chip" type="button" onClick={addMeta}>
              + Add
            </button>
          </div>
        </div>

        <div>
          <span className="detail-label">Attachments ({attachedNotes.length})</span>
          {attachedNotes.length > 0 && (
            <div className="detail-meta-list">
              {attachedNotes.map((n) => (
                <div key={n.id} className="detail-meta-row">
                  <span className="detail-meta-val" title={n.url || n.text}>
                    {n.text || n.url}
                  </span>
                  <button
                    type="button"
                    className="detail-meta-del"
                    title="Detach"
                    onClick={() => noteActions.deleteNote(state, n.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="detail-meta-add">
            <input
              type="text"
              value={attachUri}
              placeholder="https://… or URI"
              onChange={(e) => setAttachUri(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addAttachment();
                }
              }}
            />
            <input
              type="text"
              value={attachTitle}
              placeholder="title (optional)"
              onChange={(e) => setAttachTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addAttachment();
                }
              }}
            />
            <button className="detail-chip" type="button" onClick={addAttachment}>
              + Attach
            </button>
          </div>
        </div>

        {isFolder ? (
          <div>
            <span className="detail-label">State</span>
            <div className="ctx-chips" style={{ marginTop: 4 }}>
              <button
                type="button"
                className={`ctx-chip ${!item.isDone ? "chosen" : ""}`}
                onClick={() => treeActions.setDoneState(state, item.id, false)}
              >
                Open
              </button>
              <button
                type="button"
                className={`ctx-chip ${item.isDone ? "chosen" : ""}`}
                onClick={() => treeActions.setDoneState(state, item.id, true)}
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <div>
            <span className="detail-label">Status</span>
            <div className="ctx-chips" style={{ marginTop: 4 }}>
              {(
                [
                  ["", "Untriaged"],
                  ["ready", "Ready"],
                  ["in-progress", "In Progress"],
                  ["done", "Done"],
                  ["rejected", "Rejected"],
                ] as [IssueStatus, string][]
              ).map(([val, label]) => (
                <button
                  key={val || "untriaged"}
                  type="button"
                  className={`ctx-chip ${item.status === val ? "chosen" : ""}`}
                  onClick={() => treeActions.setIssueStatus(state, item.id, val)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div>
          <span className="detail-label">Kind</span>
          <div className="ctx-chips" style={{ marginTop: 4 }}>
            {(
              [
                ["note", "Note"],
                ["issue", "Issue"],
                ["folder", "Folder"],
                ["project", "Project"],
              ] as [ItemKind | "project", string][]
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`ctx-chip ${uiKind === k ? "chosen" : ""}`}
                onClick={() => treeActions.setItemKind(state, item.id, k)}
              >
                {label}
              </button>
            ))}
          </div>
          {isProject && state.t3Catalog.projects.length > 0 && (
            <div className="detail-t3-project-row">
              <span className="detail-t3-project-label">T3 Workspace</span>
              <select
                className="gcal-repeat-select"
                value={item.t3ProjectId}
                onChange={(e) => treeActions.setFolderT3Id(state, item.id, e.target.value)}
              >
                <option value="">Default (inherit)</option>
                {state.t3Catalog.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="detail-flags-row">
          <label className="detail-private-toggle">
            <input
              type="checkbox"
              checked={item.isPrivateSelf}
              onChange={(e) => treeActions.setPrivateState(state, item.id, e.target.checked)}
            />
            <span>Private</span>
          </label>
          <label className="detail-private-toggle">
            <input
              type="checkbox"
              checked={item.isArchivedSelf}
              onChange={(e) => treeActions.setArchivedState(state, item.id, e.target.checked)}
            />
            <span>Archived</span>
          </label>
        </div>
      </div>

      <div className="detail-footer">
        <button
          className="detail-btn danger"
          type="button"
          onClick={() => treeActions.deleteItem(state, item.id)}
        >
          Delete
        </button>
        <div className="spacer" />
        <button
          className="detail-btn"
          type="button"
          onClick={() => treeActions.setArchivedState(state, item.id, !item.isArchivedSelf)}
        >
          {item.isArchivedSelf ? "↩ Restore" : "Archive"}
        </button>
      </div>
    </aside>
  );
});
