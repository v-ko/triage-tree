/**
 * Synchronous actions for dependency links and interactive dependency-linking mode.
 */
import { action } from "sivkit/registries/Action";
import type { AppViewState } from "../AppViewState";
import { triage } from "../facade";
import { setSingleSelection } from "../model/selection";
import { advanceReviewAfterMutation, captureReviewSnapshot } from "./review";
import { ensureIssueOrFolderInStore } from "./treeHelpers";

class DependencyActions {
  @action
  addDependency(state: AppViewState, itemId: string, dependsOnId: string): boolean {
    const store = triage.storage.store;
    // Validate endpoints and cycles before promoting either Note into a TaskItem
    if (!store.getNode(itemId) || !store.getNode(dependsOnId)) return false;
    if (store.wouldCreateDepCycle(itemId, dependsOnId)) return false;

    const target = ensureIssueOrFolderInStore(store, itemId);
    const dep = ensureIssueOrFolderInStore(store, dependsOnId);
    if (!target || !dep) return false;

    const current = target.dependsOn;
    if (current.includes(dependsOnId)) return true;

    const reviewSnap = state.reviewMode ? captureReviewSnapshot(state) : null;

    target.replace({ depends_on: [...current, dependsOnId] });
    store.updateOne(target);

    if (reviewSnap) {
      advanceReviewAfterMutation(state, reviewSnap);
    }
    return true;
  }

  @action
  removeDependency(_state: AppViewState, itemId: string, dependsOnId: string): void {
    const store = triage.storage.store;
    const target = store.getItem(itemId) ?? store.getFolder(itemId);
    if (!target) return;
    const current = target.dependsOn;
    if (!current.includes(dependsOnId)) return;

    target.replace({ depends_on: current.filter((id) => id !== dependsOnId) });
    store.updateOne(target);
  }

  @action
  startLinkingDep(state: AppViewState, itemId: string, mode: "depends-on" | "blocks"): void {
    state.linkingDep = { itemId, mode };
    state.hoveredDepId = null;
    setSingleSelection(state, itemId);
  }

  @action
  cancelLinkingDep(state: AppViewState): void {
    state.linkingDep = null;
    state.hoveredDepId = null;
  }

  @action
  applyLinkingDep(state: AppViewState, targetId: string, keepOpen: boolean = false): void {
    const link = state.linkingDep;
    if (!link) return;
    if (targetId === link.itemId) {
      if (!keepOpen) {
        state.linkingDep = null;
        state.hoveredDepId = null;
      }
      return;
    }

    const dependentId = link.mode === "depends-on" ? link.itemId : targetId;
    const blockerId = link.mode === "depends-on" ? targetId : link.itemId;
    const dependent =
      triage.storage.store.getItem(dependentId) ?? triage.storage.store.getFolder(dependentId);
    if (dependent && dependent.dependsOn.includes(blockerId)) {
      this.removeDependency(state, dependentId, blockerId);
    } else {
      this.addDependency(state, dependentId, blockerId);
    }

    if (!keepOpen) {
      state.linkingDep = null;
      state.hoveredDepId = null;
    }
  }

  @action
  setHoveredDepId(state: AppViewState, id: string | null): void {
    state.hoveredDepId = id;
  }
}

export const dependencyActions = new DependencyActions();
