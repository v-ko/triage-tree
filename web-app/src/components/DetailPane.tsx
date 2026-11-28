import React, { useEffect, useState } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { triage } from "../facade";
import { BUFFER_ROOT_ID } from "../model/TaskItem";
import { DurationControl } from "./DurationControl";

export const DetailPane: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const [metaKey, setMetaKey] = useState("");
  const [metaVal, setMetaVal] = useState("");
  const [blockerQuery, setBlockerQuery] = useState("");
  const [nextQuery, setNextQuery] = useState("");

  useEffect(() => {
    setBlockerQuery("");
    setNextQuery("");
  }, [state.detailId]);

  const item = state.detailItem;
  if (!item) return null;

  const extraMeta = Object.entries(item.metadata).filter(
    ([k]) =>
      k !== "frozen" &&
      k !== "frozen-until" &&
      k !== "active" &&
      k !== "active-until" &&
      k !== "private" &&
      k !== "depends-on"
  );

  const isVisibleDep = (id: string) => !(state.hidePrivate && state.isEffectivelyPrivate(id));
  const blockerIds = state.getDependsOnIds(item.id).filter(isVisibleDep);
  const dependantIds = state.getDependantIds(item.id).filter(isVisibleDep);
  const allItems = Array.from(state.itemsById.values()).filter((cand) => isVisibleDep(cand.id));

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

  const nextCandidates = nextQuery.trim()
    ? allItems
        .filter(
          (cand) =>
            cand.id !== item.id &&
            !dependantIds.includes(cand.id) &&
            !triage.storage.store.wouldCreateDepCycle(cand.id, item.id) &&
            cand.title.toLowerCase().includes(nextQuery.trim().toLowerCase())
        )
        .slice(0, 6)
    : [];

  const addMeta = () => {
    if (!metaKey.trim()) return;
    treeActions.setMetaEntry(state, item.id, metaKey, metaVal);
    setMetaKey("");
    setMetaVal("");
  };

  return (
    <aside className="detail-pane" aria-label="Item properties">
      <div className="detail-header">
        <span className="detail-header-title">Item</span>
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
            placeholder="Item title…"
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
            value={item.notes}
            placeholder="Notes, links, context…"
            onChange={(e) => treeActions.updateNotes(state, item.id, e.target.value)}
          />
        </div>

        <DurationControl
          kind="active"
          label="Active"
          enabled={item.isActiveSelf}
          until={item.metadata["active-until"] || ""}
          allowIndefinite={false}
          onCommit={(enabled, until) =>
            treeActions.setActiveState(state, item.id, enabled, until)
          }
        />

        <DurationControl
          kind="freeze"
          label="Freeze"
          enabled={item.isFrozenSelf}
          until={item.metadata["frozen-until"] || ""}
          allowIndefinite={true}
          onCommit={(enabled, until) =>
            treeActions.setFreezeState(state, item.id, enabled, until)
          }
        />

        {/* Dependencies: Blocked by (red incoming) & Unlocks / Next steps (green outgoing) */}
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
                  const dep = state.itemsById.get(depId);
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
                placeholder="Search item this depends on…"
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

          <div className="detail-deps-divider" />

          <div className="detail-deps-section">
            <div className="detail-deps-head">
              <span className="detail-deps-title next">
                Unlocks / Next ({dependantIds.length})
              </span>
              <button
                type="button"
                className={`detail-chip ${
                  state.linkingDep?.itemId === item.id && state.linkingDep.mode === "blocks"
                    ? "active-green"
                    : ""
                }`}
                onClick={() => {
                  if (
                    state.linkingDep?.itemId === item.id &&
                    state.linkingDep.mode === "blocks"
                  ) {
                    treeActions.cancelLinkingDep(state);
                  } else {
                    treeActions.startLinkingDep(state, item.id, "blocks");
                  }
                }}
              >
                Pick in tree
              </button>
            </div>
            {dependantIds.length > 0 && (
              <div className="dep-chip-list">
                {dependantIds.map((nextId) => {
                  const next = state.itemsById.get(nextId);
                  if (!next) return null;
                  return (
                    <div
                      key={nextId}
                      className="dep-chip next"
                      onMouseEnter={() => treeActions.setHoveredDepId(state, nextId)}
                      onMouseLeave={() => treeActions.setHoveredDepId(state, null)}
                    >
                      <button
                        type="button"
                        className="dep-chip-jump"
                        title="Jump to item"
                        onClick={() => treeActions.jumpToItem(state, nextId)}
                      >
                        <span className="dep-chip-arrow">→</span>
                        <span className="dep-chip-title">{next.title}</span>
                        {next.parentId === BUFFER_ROOT_ID && (
                          <span className="dep-chip-tag">buffer</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="dep-chip-del"
                        title="Remove dependency"
                        onClick={() => treeActions.removeDependency(state, nextId, item.id)}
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
                value={nextQuery}
                placeholder="Search next step unlocked by this…"
                onChange={(e) => setNextQuery(e.target.value)}
              />
              {nextCandidates.length > 0 && (
                <div className="dep-search-results">
                  {nextCandidates.map((cand) => (
                    <button
                      key={cand.id}
                      type="button"
                      className="dep-search-option"
                      onClick={() => {
                        treeActions.addDependency(state, cand.id, item.id);
                        setNextQuery("");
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

        <label className="detail-private-toggle">
          <input
            type="checkbox"
            checked={item.isPrivateSelf}
            onChange={(e) => treeActions.setPrivateState(state, item.id, e.target.checked)}
          />
          <span>Private</span>
        </label>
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
      </div>
    </aside>
  );
});
