/**
 * Async procedure for Archive Settled: archives settled T3 threads in T3 Code,
 * commits local tree/agent archival atomically, and resets organization activity stats.
 */
import type { AppViewState } from "../AppViewState";
import { archiveActions } from "../actions/archive";
import { triage } from "../facade";
import { T3Thread } from "../model/Agent";

export interface ArchiveSettledResult {
  archivedItems: number;
  archivedAgents: number;
  failedAgents: Array<{ id: string; name: string; error: string }>;
}

export async function archiveSettled(
  state: AppViewState,
  itemIds: readonly string[],
  agentIds: readonly string[],
  keepAgentIds: readonly string[] = []
): Promise<ArchiveSettledResult> {
  const store = triage.storage.store;
  const succeededAgentIds: string[] = [];
  const failedAgents: Array<{ id: string; name: string; error: string }> = [];

  const uniqueAgentIds = Array.from(new Set(agentIds));
  const results = await Promise.allSettled(
    uniqueAgentIds.map(async (aid) => {
      const ag = store.getAgent(aid);
      if (!ag) return { id: aid, skipped: true };
      if (ag instanceof T3Thread && !ag.archived) {
        await triage.t3.updateThreadState(ag.id, "archive");
      }
      return { id: aid, skipped: false };
    })
  );

  results.forEach((res, idx) => {
    const aid = uniqueAgentIds[idx];
    if (res.status === "fulfilled") {
      if (!res.value.skipped) succeededAgentIds.push(aid);
    } else {
      const ag = store.getAgent(aid);
      const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
      failedAgents.push({ id: aid, name: ag?.name || aid, error: msg });
    }
  });

  const keepAll = [...keepAgentIds, ...failedAgents.map((f) => f.id)];
  const archivedItemsCount = itemIds.filter((id) => {
    const node = store.getNode(id);
    return Boolean(node && !node.archivedAt);
  }).length;
  const hadArchiveTargets = itemIds.length > 0 || uniqueAgentIds.length > 0;
  if (archivedItemsCount > 0 || succeededAgentIds.length > 0) {
    archiveActions.archiveItems(state, itemIds, {
      archiveAgentIds: succeededAgentIds,
      keepAgentIds: keepAll,
    });
  }
  if (!hadArchiveTargets || archivedItemsCount > 0 || succeededAgentIds.length > 0) {
    archiveActions.resetOrgActivityStats();
  }

  return {
    archivedItems: archivedItemsCount,
    archivedAgents: succeededAgentIds.length,
    failedAgents,
  };
}
