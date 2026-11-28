import React from "react";
import { observer } from "mobx-react-lite";
import { AppViewState } from "../AppViewState";
import { treeActions } from "../actions/tree";
import { UserIcon } from "./Icons";

export const TreeHeader: React.FC<{ state: AppViewState }> = observer(({ state }) => {
  const rev = state.reviewableRows;
  const pos = state.reviewMode ? rev.findIndex((r) => r.item.id === state.reviewId) : -1;
  const linking = state.linkingDep;
  const linkingItem = linking ? state.itemsById.get(linking.itemId) : null;

  return (
    <div className="tree-header">
      <span className="tree-header-title">Tree</span>
      <span
        className={`conn-dot ${state.connected ? "online" : ""}`}
        title={state.connected ? "Synced with SivKit server" : "Connecting…"}
      />
      {linking && linkingItem && (
        <div className={`linking-banner ${linking.mode}`}>
          <span className="linking-banner-text">
            {linking.mode === "depends-on"
              ? `Click blocker for "${linkingItem.title}"`
              : `Click next step unlocked by "${linkingItem.title}"`}
          </span>
          <button
            type="button"
            className="linking-banner-btn"
            onClick={() => treeActions.cancelLinkingDep(state)}
          >
            Done (Esc)
          </button>
        </div>
      )}
      <div className="spacer" />
      {state.reviewMode && (
        <div className="review-nav-group">
          <span className="review-progress">
            {rev.length ? `${pos >= 0 ? pos + 1 : 0} / ${rev.length}` : "0 / 0"}
          </span>
          <button
            className="hdr-btn"
            type="button"
            title="Previous reviewable (Shift+Space / ↑)"
            onClick={() => treeActions.stepReview(state, -1)}
          >
            ↑
          </button>
          <button
            className="hdr-btn"
            type="button"
            title="Next reviewable (Space / ↓)"
            onClick={() => treeActions.stepReview(state, 1)}
          >
            ↓
          </button>
        </div>
      )}
      <button
        className={`hdr-btn icon-btn ${!state.hidePrivate ? "active" : ""}`}
        type="button"
        title={state.hidePrivate ? "Show private trees" : "Hide private trees"}
        aria-label={state.hidePrivate ? "Show private trees" : "Hide private trees"}
        aria-pressed={!state.hidePrivate}
        onClick={() => treeActions.toggleHidePrivate(state)}
      >
        <UserIcon />
      </button>
      <button
        className={`hdr-btn ${state.reviewMode ? "active" : ""}`}
        type="button"
        title="Toggle Review Mode (r)"
        onClick={() => treeActions.setReviewMode(state, !state.reviewMode)}
      >
        {state.reviewMode ? "Exit Review" : "Review"}
      </button>
      <button
        className={`hdr-btn ${!state.bufferCollapsed ? "active" : ""}`}
        type="button"
        title="Toggle Buffer panel"
        onClick={() => treeActions.toggleBufferCollapsed(state)}
      >
        Buffer ({state.bufferItems.length})
      </button>
    </div>
  );
});
