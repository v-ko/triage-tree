import assert from "node:assert/strict";
import test from "node:test";
import {
  collectFolderStatusIndicators,
  type DerivedNodeState,
  type FolderStatusRollupNode,
  type IssueStatus,
  type ItemKind,
} from "../src/model/taskLogic.ts";

function makeNode(
  id: string,
  parentId: string,
  overrides: Partial<FolderStatusRollupNode> = {}
): FolderStatusRollupNode {
  const status: IssueStatus = overrides.status ?? "";
  const nodeKind: ItemKind = overrides.nodeKind ?? "issue";
  return {
    id,
    parentId,
    title: overrides.title ?? id,
    nodeKind,
    status,
    isDone: overrides.isDone ?? status === "done",
    isRejected: overrides.isRejected ?? status === "rejected",
    isFrozenSelf: overrides.isFrozenSelf ?? false,
    isPrivateSelf: overrides.isPrivateSelf ?? false,
    isArchivedSelf: overrides.isArchivedSelf ?? false,
    isPeriodicSelf: overrides.isPeriodicSelf ?? false,
    metadata: overrides.metadata ?? {},
  };
}

function makeFixture(nodes: FolderStatusRollupNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const childrenByParentId = new Map<string, FolderStatusRollupNode[]>();
  for (const n of nodes) {
    let bucket = childrenByParentId.get(n.parentId);
    if (!bucket) {
      bucket = [];
      childrenByParentId.set(n.parentId, bucket);
    }
    bucket.push(n);
  }
  const derivedNodeStates = new Map<string, DerivedNodeState>();
  return {
    getNode: (id: string) => byId.get(id),
    childrenByParentId,
    derivedNodeStates,
  };
}

test("collapsed folders aggregate descendant statuses by urgency and skip archived, periodic, and hidden-private items", () => {
  const nodes: FolderStatusRollupNode[] = [
    makeNode("folder", "root", { nodeKind: "folder", title: "UI Folder" }),
    makeNode("tDraft", "folder", { status: "" }),
    makeNode("tReady", "folder", { status: "ready" }),
    makeNode("sub", "folder", { nodeKind: "folder", title: "Nested" }),
    makeNode("tQa", "sub", { status: "qa-needed" }),
    makeNode("tReview", "sub", { status: "review-needed" }),
    makeNode("tProg", "sub", { status: "in-progress" }),
    makeNode("doneSub", "folder", { nodeKind: "folder", status: "done", isDone: true }),
    makeNode("tRej", "folder", { status: "rejected" }),
    makeNode("tArchived", "folder", { status: "review-needed", isArchivedSelf: true }),
    makeNode("tPrivate", "folder", { status: "qa-needed", isPrivateSelf: true }),
    makeNode("periodicHost", "folder", { nodeKind: "folder", isPeriodicSelf: true }),
    makeNode("tBlueprint", "periodicHost", { status: "ready" }),
    makeNode("skipReviewDraft", "folder", { status: "", metadata: { "skip-review": "true" } }),
  ];
  const fx = makeFixture(nodes);

  const visible = collectFolderStatusIndicators("folder", { ...fx, hidePrivate: true });
  assert.deepEqual(
    visible.map((e) => [e.id, e.status, e.frozen]),
    [
      ["tReview", "review-needed", false],
      ["tQa", "qa-needed", false],
      ["tProg", "in-progress", false],
      ["tReady", "ready", false],
      ["tDraft", "", false],
      ["doneSub", "done", false],
      ["tRej", "rejected", false],
    ]
  );

  // Nested regular folder aggregates only its own subtree
  const subOnly = collectFolderStatusIndicators("sub", { ...fx, hidePrivate: true });
  assert.deepEqual(
    subOnly.map((e) => [e.id, e.status]),
    [
      ["tReview", "review-needed"],
      ["tQa", "qa-needed"],
      ["tProg", "in-progress"],
    ]
  );

  // Showing private items includes private descendants in tree order within status
  const withPrivate = collectFolderStatusIndicators("folder", { ...fx, hidePrivate: false });
  assert.deepEqual(
    withPrivate.filter((e) => e.status === "qa-needed").map((e) => e.id),
    ["tQa", "tPrivate"]
  );

  // Periodic hosts and folders inside periodic templates do not aggregate template blueprints
  const periodicSub = makeNode("periodicSub", "periodicHost", { nodeKind: "folder" });
  const periodicSubTask = makeNode("periodicSubTask", "periodicSub", { status: "ready" });
  const fxPeriodic = makeFixture([...nodes, periodicSub, periodicSubTask]);
  assert.deepEqual(collectFolderStatusIndicators("periodicHost", { ...fxPeriodic, hidePrivate: false }), []);
  assert.deepEqual(collectFolderStatusIndicators("periodicSub", { ...fxPeriodic, hidePrivate: false }), []);

  // Non-folder nodes return empty
  assert.deepEqual(collectFolderStatusIndicators("tReady", { ...fx, hidePrivate: false }), []);
});

test("collapsed folders inherit ancestor frozen and private state consistently with expanded rows", () => {
  const nodes: FolderStatusRollupNode[] = [
    makeNode("frozenProj", "root", { nodeKind: "folder", isFrozenSelf: true }),
    makeNode("childFolder", "frozenProj", { nodeKind: "folder" }),
    makeNode("tReady", "childFolder", { status: "ready" }),
    makeNode("tDraft", "childFolder", { status: "" }),
    makeNode("tDone", "childFolder", { status: "done" }),
    makeNode("privParent", "root", { nodeKind: "folder", isPrivateSelf: true }),
    makeNode("privChildFolder", "privParent", { nodeKind: "folder" }),
    makeNode("tPrivTask", "privChildFolder", { status: "in-progress" }),
  ];
  const fx = makeFixture(nodes);

  // Under a frozen ancestor, active Drafts suppress their dot, Ready shows frozen, Done stays unfrozen
  const underFrozen = collectFolderStatusIndicators("childFolder", { ...fx, hidePrivate: false });
  assert.deepEqual(
    underFrozen.map((e) => [e.id, e.status, e.frozen]),
    [
      ["tReady", "ready", true],
      ["tDone", "done", false],
    ]
  );

  // Under a private ancestor, hidePrivate suppresses the child folder's rollup
  assert.deepEqual(
    collectFolderStatusIndicators("privChildFolder", { ...fx, hidePrivate: true }),
    []
  );
  assert.deepEqual(
    collectFolderStatusIndicators("privChildFolder", { ...fx, hidePrivate: false }).map((e) => e.id),
    ["tPrivTask"]
  );
});
