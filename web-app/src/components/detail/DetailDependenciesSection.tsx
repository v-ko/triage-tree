import React, { useState } from "react";
import { observer } from "mobx-react-lite";
import type { AppViewState, TreeNodeViewState } from "../../AppViewState";
import { treeActions } from "../../actions/tree";
import { BUFFER_ROOT_ID } from "../../model/TaskItem";

export interface DetailDependenciesSectionProps {
  state: AppViewState;
  item: TreeNodeViewState;
}

export const DetailDependenciesSection: React.FC<DetailDependenciesSectionProps> = observer(
  ({ state, item }) => {
    const [blockerQuery, setBlockerQuery] = useState("");

    const isVisibleDep = (id: string) => !(state.hidePrivate && state.isEffectivelyPrivate(id));
    const blockerIds = state.getDependsOnIds(item.id).filter(isVisibleDep);
    const allItems = Array.from(state.treeNodesById.values()).filter((cand) =>
      isVisibleDep(cand.id)
    );

    const blockerCandidates = blockerQuery.trim()
      ? allItems
          .filter(
            (cand) =>
              cand.id !== item.id &&
              !blockerIds.includes(cand.id) &&
              !state.wouldCreateDepCycle(item.id, cand.id) &&
              cand.title.toLowerCase().includes(blockerQuery.trim().toLowerCase())
          )
          .slice(0, 6)
      : [];

    return (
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
    );
  }
);
