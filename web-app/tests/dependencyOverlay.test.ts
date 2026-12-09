import assert from "node:assert/strict";
import test from "node:test";
import { resolveDependencyRowTarget, type DepRowNode } from "../src/model/taskLogic.ts";

function makeTree(nodes: DepRowNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return (id: string) => byId.get(id);
}

test("dependency row target hides archived and hidden-private items instead of snapping to parent folders", () => {
  const nodes: DepRowNode[] = [
    { id: "proj", parentId: "root", isArchivedSelf: false, isPrivateSelf: false },
    { id: "sub", parentId: "proj", isArchivedSelf: false, isPrivateSelf: false },
    { id: "blocker", parentId: "sub", isArchivedSelf: false, isPrivateSelf: false },
    { id: "archivedSub", parentId: "proj", isArchivedSelf: true, isPrivateSelf: false },
    { id: "childOfArchived", parentId: "archivedSub", isArchivedSelf: false, isPrivateSelf: false },
    { id: "privBlocker", parentId: "proj", isArchivedSelf: false, isPrivateSelf: true },
    { id: "bufBlocker", parentId: "__buffer__", isArchivedSelf: false, isPrivateSelf: false },
  ];
  const getNode = makeTree(nodes);

  // Visible active blocker anchors directly on its own row
  const expandedVisible = new Set(["proj", "sub", "blocker"]);
  assert.deepEqual(
    resolveDependencyRowTarget("blocker", {
      getNode,
      visibleRowIds: expandedVisible,
      collapsedIds: new Set(),
      hidePrivate: true,
    }),
    { rowId: "blocker", viaCollapsed: false }
  );

  // Active blocker hidden inside a collapsed folder falls back to the collapsed ancestor
  const collapsedVisible = new Set(["proj"]);
  assert.deepEqual(
    resolveDependencyRowTarget("blocker", {
      getNode,
      visibleRowIds: collapsedVisible,
      collapsedIds: new Set(["proj"]),
      hidePrivate: true,
    }),
    { rowId: "proj", viaCollapsed: true }
  );

  // Archiving the blocker must return null instead of drawing a line to its expanded or collapsed folder parent
  nodes[2].isArchivedSelf = true;
  assert.equal(
    resolveDependencyRowTarget("blocker", {
      getNode,
      visibleRowIds: new Set(["proj", "sub"]),
      collapsedIds: new Set(),
      hidePrivate: true,
    }),
    null
  );
  assert.equal(
    resolveDependencyRowTarget("blocker", {
      getNode,
      visibleRowIds: collapsedVisible,
      collapsedIds: new Set(["proj"]),
      hidePrivate: true,
    }),
    null
  );

  // A blocker whose ancestor folder was archived also stays hidden instead of attaching to the outer project
  assert.equal(
    resolveDependencyRowTarget("childOfArchived", {
      getNode,
      visibleRowIds: new Set(["proj"]),
      collapsedIds: new Set(),
      hidePrivate: true,
    }),
    null
  );

  // Private blocker hidden by hidePrivate must not attach to its public parent folder
  assert.equal(
    resolveDependencyRowTarget("privBlocker", {
      getNode,
      visibleRowIds: new Set(["proj"]),
      collapsedIds: new Set(),
      hidePrivate: true,
    }),
    null
  );
  assert.deepEqual(
    resolveDependencyRowTarget("privBlocker", {
      getNode,
      visibleRowIds: new Set(["proj", "privBlocker"]),
      collapsedIds: new Set(),
      hidePrivate: false,
    }),
    { rowId: "privBlocker", viaCollapsed: false }
  );

  // Buffer blocker (no rendered tree ancestor) returns null
  assert.equal(
    resolveDependencyRowTarget("bufBlocker", {
      getNode,
      visibleRowIds: new Set(["proj"]),
      collapsedIds: new Set(),
      hidePrivate: false,
    }),
    null
  );
});
