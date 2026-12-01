import { Entity, EntityData } from "sivkit/model/Entity";

export const TREE_ROOT_ID = "__tree_root__";
export const BUFFER_ROOT_ID = "__buffer_root__";

export interface TreeNodeData extends EntityData {
  rank: number;
  created_at: string;
}

export abstract class TreeNode<T extends TreeNodeData = TreeNodeData> extends Entity<T> {
  get rank(): number {
    return this._data.rank;
  }

  get createdAt(): string {
    return this._data.created_at;
  }

  static sortByRank<U extends { rank: number; id: string }>(items: U[]): U[] {
    return [...items].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  }

  static getNewRankAt(sortedSiblings: { rank: number }[], index: number): number {
    if (sortedSiblings.length === 0) return 1;
    if (index <= 0) return sortedSiblings[0].rank / 2;
    if (index >= sortedSiblings.length) {
      return sortedSiblings[sortedSiblings.length - 1].rank + 1;
    }
    return (sortedSiblings[index - 1].rank + sortedSiblings[index].rank) / 2;
  }
}
