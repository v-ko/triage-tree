import React, { useEffect, useRef } from "react";
import { observer } from "mobx-react-lite";
import type { AppViewState, TreeNodeViewState } from "../../AppViewState";
import { treeActions } from "../../actions/tree";
import {
  computeEffectiveImportance,
  formatImportance,
  importanceToLogSliderPos,
  logSliderPosToImportance,
  stepImportanceKeyboard,
} from "../../model/TaskItem";

export interface DetailImportanceSectionProps {
  state: AppViewState;
  item: TreeNodeViewState;
  draftImportance: number | null;
  baselineImportance: number | null;
  onChangeImportance: (val: number | null) => void;
  clearPreviewRef: React.MutableRefObject<() => void>;
}

export const DetailImportanceSection: React.FC<DetailImportanceSectionProps> = observer(
  ({ state, item, draftImportance, baselineImportance, onChangeImportance, clearPreviewRef }) => {
    const ownsImpPreviewRef = useRef<boolean>(false);
    const ownsPrismHighlightRef = useRef<string | null>(null);
    const pointerDraggingImpRef = useRef<boolean>(false);
    const impDragCleanupRef = useRef<(() => void) | null>(null);

    const clearImpPreview = () => {
      pointerDraggingImpRef.current = false;
      if (impDragCleanupRef.current) {
        impDragCleanupRef.current();
        impDragCleanupRef.current = null;
      }
      if (ownsImpPreviewRef.current) {
        ownsImpPreviewRef.current = false;
        treeActions.setImportancePreview(state, null);
      }
      if (ownsPrismHighlightRef.current !== null) {
        const ownedId = ownsPrismHighlightRef.current;
        ownsPrismHighlightRef.current = null;
        if (state.activePrismItemId === ownedId) {
          treeActions.setActivePrismItem(state, null);
        }
      }
    };

    clearPreviewRef.current = clearImpPreview;

    useEffect(() => {
      return () => {
        clearImpPreview();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state, item.id]);

    const prism = state.getNodePrism(item.id);
    const importanceToPos = (val: number | null): number =>
      val !== null ? Math.round(1 + importanceToLogSliderPos(val) * 999) : 0;
    const sliderPos = importanceToPos(draftImportance);
    const baselinePos = importanceToPos(baselineImportance);
    const draftEffective = computeEffectiveImportance(
      draftImportance,
      prism.parentMultiplier,
      prism.hasRatedAncestor
    );
    const posToImportance = (rawPos: number, snapCenter: boolean): number | null => {
      if (rawPos <= 0) return null;
      if (rawPos === baselinePos) return baselineImportance;
      return logSliderPosToImportance((rawPos - 1) / 999, {
        snapCenterRadius: snapCenter ? 0.04 : 0,
      });
    };
    const commitSliderValue = (val: number | null) => {
      ownsImpPreviewRef.current = true;
      treeActions.setImportancePreview(state, {
        itemId: item.id,
        importance: val,
      });
      onChangeImportance(val);
    };

    return (
      <div className="detail-importance-row">
        <span className="detail-label">Importance</span>
        <div className="detail-importance-slider-wrap">
          <input
            type="range"
            className="detail-importance-slider"
            min={0}
            max={1000}
            step={1}
            value={sliderPos}
            onPointerDown={() => {
              pointerDraggingImpRef.current = true;
              ownsImpPreviewRef.current = true;
              treeActions.setImportancePreview(state, {
                itemId: item.id,
                importance: draftImportance,
              });
              if (prism.hasRatedAncestor) {
                ownsPrismHighlightRef.current = item.id;
                treeActions.setActivePrismItem(state, item.id);
              }
              if (impDragCleanupRef.current) impDragCleanupRef.current();
              const finish = () => clearImpPreview();
              window.addEventListener("pointerup", finish);
              window.addEventListener("pointercancel", finish);
              impDragCleanupRef.current = () => {
                window.removeEventListener("pointerup", finish);
                window.removeEventListener("pointercancel", finish);
              };
            }}
            onKeyDown={(e) => {
              if (
                e.key === "ArrowRight" ||
                e.key === "ArrowUp" ||
                e.key === "ArrowLeft" ||
                e.key === "ArrowDown" ||
                e.key === "Home" ||
                e.key === "End"
              ) {
                e.preventDefault();
                const nextVal =
                  e.key === "Home"
                    ? null
                    : e.key === "End"
                      ? 10.0
                      : stepImportanceKeyboard(
                          draftImportance,
                          e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : -1
                        );
                commitSliderValue(nextVal);
              }
            }}
            onChange={(e) => {
              const val = posToImportance(Number(e.target.value), pointerDraggingImpRef.current);
              commitSliderValue(val);
            }}
            onBlur={() => clearImpPreview()}
          />
          <span className="detail-imp-center-tick" aria-hidden="true" />
        </div>
        <span className="detail-importance-val">
          {prism.hasRatedAncestor ? (
            draftImportance !== null ? (
              <>
                ×{formatImportance(draftImportance)}
                <span className="detail-imp-eff"> → {formatImportance(draftEffective)}</span>
              </>
            ) : (
              <span className="detail-imp-eff">inh {formatImportance(prism.parentMultiplier)}</span>
            )
          ) : draftImportance !== null ? (
            formatImportance(draftImportance)
          ) : (
            "—"
          )}
        </span>
      </div>
    );
  }
);
