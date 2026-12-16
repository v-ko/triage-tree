import assert from "node:assert/strict";
import test from "node:test";
import {
  collectArchivableSettledItems,
  collectArchivedTreeRows,
  type ArchivableNodeInput,
} from "../src/model/archive.ts";

const TREE_ROOT = "__tree_root__";
const BUFFER_ROOT = "__buffer_root__";

function node(
  id: string,
  title: string,
  overrides: Partial<ArchivableNodeInput> = {}
): ArchivableNodeInput {
  return {
    id,
    title,
    nodeKind: "issue",
    isDone: false,
    isRejected: false,
    isArchivedSelf: false,
    isPrivateSelf: false,
    isPeriodicSelf: false,
    archivedAt: null,
    createdAt: "2026-12-16T10:00:00Z",
    ...overrides,
  };
}

test("archivableSettledItems picks up settled issues and folders in Buffer alongside active tree items", () => {
  const treeDone = node("t1", "Tree win", { isDone: true });
  const bufDone = node("b1", "Buffer done", { isDone: true });
  const bufRejected = node("b2", "Buffer rejected", { isRejected: true });
  const bufOpen = node("b3", "Buffer open");
  const bufPrivateDone = node("b4", "Secret buffer win", { isDone: true, isPrivateSelf: true });
  const bufNote = node("bn1", "Plain buffer note", { nodeKind: "note" });
  const bufOpenFolder = node("bf1", "Parked folder", { nodeKind: "folder" });
  const bufNestedDone = node("bf1-done", "Nested done", { isDone: true });
  const bufDoneFolder = node("bf2", "Done parked folder", { nodeKind: "folder", isDone: true });
  const bufDoneFolderChild = node("bf2-child", "Done child", { isDone: true });
  const bufAlreadyArchived = node("b5", "Already archived", {
    isDone: true,
    isArchivedSelf: true,
    archivedAt: "2026-12-16T09:00:00Z",
  });

  const byParent = new Map<string, ArchivableNodeInput[]>([
    [TREE_ROOT, [treeDone]],
    [
      BUFFER_ROOT,
      [
        bufDone,
        bufRejected,
        bufOpen,
        bufPrivateDone,
        bufNote,
        bufOpenFolder,
        bufDoneFolder,
        bufAlreadyArchived,
      ],
    ],
    ["bf1", [bufNestedDone]],
    ["bf2", [bufDoneFolderChild]],
  ]);

  // 1. With hidePrivate enabled, settled Buffer issues/folders are collected with Buffer chain while private/open/note/archived items are skipped
  const visible = collectArchivableSettledItems(byParent, {
    hidePrivate: true,
    treeRootId: TREE_ROOT,
    bufferRootId: BUFFER_ROOT,
  });
  assert.deepEqual(
    visible.map((entry) => ({
      id: entry.item.id,
      chain: entry.chain,
      nestedCount: entry.nestedCount,
    })),
    [
      { id: "t1", chain: [], nestedCount: 0 },
      { id: "b1", chain: ["Buffer"], nestedCount: 0 },
      { id: "b2", chain: ["Buffer"], nestedCount: 0 },
      { id: "bf1-done", chain: ["Buffer", "Parked folder"], nestedCount: 0 },
      { id: "bf2", chain: ["Buffer"], nestedCount: 1 },
    ]
  );

  // 2. With hidePrivate disabled, private settled Buffer items are also picked up
  const withPrivate = collectArchivableSettledItems(byParent, {
    hidePrivate: false,
    treeRootId: TREE_ROOT,
    bufferRootId: BUFFER_ROOT,
  });
  assert.equal(
    withPrivate.some((entry) => entry.item.id === "b4"),
    true
  );

  // 3. Archiving both a direct Buffer item and a child inside an open Buffer folder surfaces both in Archive
  bufDone.isArchivedSelf = true;
  bufDone.archivedAt = "2026-12-16T12:00:00Z";
  bufNestedDone.isArchivedSelf = true;
  bufNestedDone.archivedAt = "2026-12-16T12:05:00Z";

  const archived = collectArchivedTreeRows(byParent, {
    hidePrivate: true,
    treeRootId: TREE_ROOT,
    bufferRootId: BUFFER_ROOT,
  });
  assert.deepEqual(
    archived.map((row) => ({
      id: row.item.id,
      chain: row.chain,
      depth: row.depth,
      isRootArchived: row.isRootArchived,
    })),
    [
      { id: "bf1-done", chain: ["Buffer", "Parked folder"], depth: 0, isRootArchived: true },
      { id: "b1", chain: ["Buffer"], depth: 0, isRootArchived: true },
      { id: "b5", chain: ["Buffer"], depth: 0, isRootArchived: true },
    ]
  );
});
