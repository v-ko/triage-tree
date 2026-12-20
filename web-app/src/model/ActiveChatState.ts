import { Entity, EntityData, entityType } from "sivkit/model/Entity";
import type { ThreadOpenTarget } from "./UserSettings";

export const ACTIVE_CHAT_STATE_ID = "__active_chat__";

export interface ActiveChatStateData extends EntityData {
  id: string;
  parent_id: string;
  target: string;
  thread_id: string | null;
  connected: boolean;
}

export interface ActiveChatInfo {
  target: ThreadOpenTarget;
  threadId: string | null;
  connected: boolean;
}

export const CHAT_TARGET_UI: Record<
  ThreadOpenTarget,
  { badge: string; label: string }
> = {
  vii: { badge: "Vii", label: "Vii Chat" },
  t3: { badge: "T3", label: "T3 Code" },
};

export function normalizeChatTarget(raw: unknown): ThreadOpenTarget {
  return raw === "t3" ? "t3" : "vii";
}

@entityType("ActiveChatState")
export class ActiveChatState extends Entity<ActiveChatStateData> {
  static create(
    opts?: Partial<Omit<ActiveChatStateData, "id">>
  ): ActiveChatState {
    return new ActiveChatState({
      id: ACTIVE_CHAT_STATE_ID,
      parent_id: opts?.parent_id ?? "",
      target: normalizeChatTarget(opts?.target),
      thread_id:
        typeof opts?.thread_id === "string" && opts.thread_id.trim()
          ? opts.thread_id.trim()
          : null,
      connected: Boolean(opts?.connected),
    });
  }

  get target(): ThreadOpenTarget {
    return normalizeChatTarget(this._data.target);
  }

  get threadId(): string | null {
    return typeof this._data.thread_id === "string" && this._data.thread_id.trim()
      ? this._data.thread_id.trim()
      : null;
  }

  get connected(): boolean {
    return Boolean(this._data.connected);
  }

  toInfo(): ActiveChatInfo {
    return {
      target: this.target,
      threadId: this.threadId,
      connected: this.connected,
    };
  }
}
