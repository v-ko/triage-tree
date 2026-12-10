import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyOrgAction,
  formatOrgActivityBreakdown,
  mergeOrgActionCounts,
  ORG_STATS_ID,
  totalOrgActionCount,
} from "../src/model/orgStats.ts";

test("classifies organization & review actions accurately and ignores non-org mutations", () => {
  // Buffer placement vs in-tree move (including mixed batch moveItemsToTree)
  assert.deepEqual(
    classifyOrgAction("[user]moveBufferNoteToTree", {
      n1: ["n1", { parent_id: "__buffer_root__", rank: 1 }, { parent_id: "proj1", rank: 2 }],
    }),
    { buffer_placed: 1 }
  );
  assert.deepEqual(
    classifyOrgAction("[user]moveItemsToTree", {
      n1: ["n1", { parent_id: "__buffer_root__", rank: 1 }, { parent_id: "proj1", rank: 2 }],
      t1: ["t1", { parent_id: "proj1", rank: 1 }, { parent_id: "proj2", rank: 1 }],
      t2: ["t2", { rank: 2 }, { rank: 3 }],
    }),
    { buffer_placed: 1, tree_moved: 2 }
  );
  // Dismissing a Buffer agent to __unplaced_agents__ must NOT count as placing from Buffer
  assert.deepEqual(
    classifyOrgAction("[user]unparkAgent", {
      ag1: [
        "ag1",
        { parent_id: "__buffer_root__", metadata: {} },
        { parent_id: "__unplaced_agents__", metadata: { dismissed_from_buffer: true } },
      ],
    }),
    { tree_moved: 1 }
  );

  // Importance rating: Spread rescales N items in one click -> counts as 1 action
  assert.deepEqual(
    classifyOrgAction("[user]rescaleImportances", {
      t1: ["t1", { importance: 1 }, { importance: 0.75 }],
      t2: ["t2", { importance: 2 }, { importance: 1.5 }],
      t3: ["t3", { importance: 3 }, { importance: 2.5 }],
    }),
    { importance_rated: 1 }
  );
  assert.deepEqual(
    classifyOrgAction("[user]nudgePriorityItem", {
      t1: ["t1", { importance: 1 }, { importance: 1.4 }],
    }),
    { importance_rated: 1 }
  );

  // Skip for today and setDueDate
  assert.deepEqual(
    classifyOrgAction("[user]skipForToday", {
      t1: ["t1", { leeway_until: null }, { leeway_until: "2026-12-10", leeway_since: "2026-12-09" }],
    }),
    { leeway_scheduled: 1 }
  );
  assert.deepEqual(
    classifyOrgAction("[user]setDueDate", {
      // Promoting a plain Note with empty leeway_until=null must not count as scheduling
      n1: ["n1", { type_name: "Note" }, { type_name: "TaskItem", leeway_until: null }],
    }),
    {}
  );

  // Triage actions ignore side-effect T3Thread pending_dispatch updates and rescued agents
  assert.deepEqual(
    classifyOrgAction("[user]setIssueStatus", {
      t1: ["t1", { status: "" }, { status: "ready" }],
      ag1: ["ag1", { pending_dispatch: false }, { pending_dispatch: true }],
    }),
    { triaged: 1 }
  );

  // Subtree deletion counts only root deleted nodes (ignoring nested children & rescued agents)
  assert.deepEqual(
    classifyOrgAction("[user]deleteSelectedTreeItems", {
      f1: ["f1", { id: "f1", parent_id: "__tree_root__", type_name: "Folder" }, {}],
      c1: ["c1", { id: "c1", parent_id: "f1", type_name: "TaskItem" }, {}],
      c2: ["c2", { id: "c2", parent_id: "c1", type_name: "Note" }, {}],
      t2: ["t2", { id: "t2", parent_id: "__tree_root__", type_name: "TaskItem" }, {}],
      ag1: ["ag1", { parent_id: "c1" }, { parent_id: "__buffer_root__" }],
    }),
    { cleaned_up: 2 }
  );

  // saveDetailDraft counts only organization field changes (not title/description/repo edits or null defaults)
  assert.deepEqual(
    classifyOrgAction("[user]saveDetailDraft", {
      t1: ["t1", { title: "Old", description: "a" }, { title: "New", description: "b" }],
      "project-ws:t1": ["project-ws:t1", {}, { id: "project-ws:t1", repo_path: "/tmp/repo" }],
    }),
    {}
  );
  assert.deepEqual(
    classifyOrgAction("[user]saveDetailDraft", {
      n1: [
        "n1",
        { type_name: "Note" },
        { type_name: "TaskItem", importance: null, leeway_until: null, status: "" },
      ],
    }),
    { triaged: 1 }
  );
  assert.deepEqual(
    classifyOrgAction("[user]saveDetailDraft", {
      t1: [
        "t1",
        { importance: 1, leeway_until: null, status: "" },
        { importance: 3, leeway_until: "2026-12-15", status: "ready" },
      ],
    }),
    { importance_rated: 1, leeway_scheduled: 1, triaged: 1 }
  );

  // Capture, inline edits, tomatoes, Archive Settled sweeps, and stats-only deltas are ignored
  assert.deepEqual(
    classifyOrgAction("[user]addTreeItem", { n1: ["n1", {}, { id: "n1", type_name: "Note" }] }),
    {}
  );
  assert.deepEqual(
    classifyOrgAction("[user]finishInlineEdit", {
      n1: ["n1", { id: "n1", parent_id: "__tree_root__", type_name: "Note" }, {}],
    }),
    {}
  );
  assert.deepEqual(
    classifyOrgAction("[user]archiveItems", {
      t1: ["t1", { archived_at: null }, { archived_at: "2026-12-09T12:00:00Z" }],
    }),
    {}
  );
  assert.deepEqual(
    classifyOrgAction("[user]setImportance", {
      [ORG_STATS_ID]: [ORG_STATS_ID, { counts: {} }, { counts: { importance_rated: 1 } }],
    }),
    {}
  );
});

test("merges, totals, and formats org activity counts in stable category order", () => {
  let counts = mergeOrgActionCounts({}, { importance_rated: 2, buffer_placed: 1 });
  counts = mergeOrgActionCounts(counts, { leeway_scheduled: 3, importance_rated: 1 });
  assert.equal(totalOrgActionCount(counts), 7);
  assert.deepEqual(
    formatOrgActivityBreakdown(counts).map((item) => [item.category, item.count, item.shortLabel]),
    [
      ["buffer_placed", 1, "From Buffer"],
      ["importance_rated", 3, "Rated"],
      ["leeway_scheduled", 3, "Scheduled"],
    ]
  );
});
