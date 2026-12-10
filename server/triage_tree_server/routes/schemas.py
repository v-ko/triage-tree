"""Pydantic request schemas for Triage Tree HTTP endpoints."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class CreateFolderRequest(BaseModel):
    title: str
    description: str = ""
    parent_id: str | None = None
    is_project: bool = False
    is_periodic: bool = False
    period: str | None = None
    period_days: str | None = None
    period_anchor: str | None = None
    next_due: str | None = None
    done: bool = False
    importance: float | None = None
    frozen: bool = False
    leeway_until: str | None = None
    leeway_since: str | None = None
    frozen_until: str | None = None
    frozen_since: str | None = None
    depends_on: list[str] = Field(default_factory=list)
    t3_project_id: str | None = None
    background: dict[str, Any] | None = None
    private: bool = False
    metadata: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = False


class CreateItemRequest(BaseModel):
    title: str
    description: str = ""
    notes: str = ""
    parent_id: str | None = None
    status: str = ""
    importance: float | None = None
    tomatoes: int = 0
    frozen: bool = False
    leeway_until: str | None = None
    leeway_since: str | None = None
    frozen_until: str | None = None
    frozen_since: str | None = None
    depends_on: list[str] = Field(default_factory=list)
    human_assignee: str | None = None
    last_assignee_name: str | None = None
    private: bool = False
    archived_at: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = True


class MoveAgentRequest(BaseModel):
    parent_id: str
    name: str | None = None
    pending_dispatch: bool | None = None
    prepend: bool = False


class AssignItemRequest(BaseModel):
    assignee: str | None = None
    assignee_title: str = ""
    destination: str | None = None
    return_to_buffer: bool = False
    notify: bool = False


class SetItemStatusRequest(BaseModel):
    status: str


class AssignNewAgentRequest(BaseModel):
    project_id: str | None = None
    title: str | None = None
    model_selection: dict[str, Any] | None = None
    worktree_path: str | None = None
    branch: str | None = None
    notify: bool = False


class CreateBufferNoteRequest(BaseModel):
    text: str = ""
    title: str = ""
    notes: str = ""
    url: str = ""
    uri: str = ""
    metadata: dict[str, Any] = Field(default_factory=dict)
    style: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = True


class CreateSuggestionRequest(BaseModel):
    id: str | None = None
    note: str = ""
    delta: dict[str, Any] | None = None
    tree_items: list[dict[str, Any]] | None = None
    tree_ops: list[dict[str, Any]] | None = None
    prepend: bool = False


class UpdateSuggestionRequest(BaseModel):
    note: str | None = None
    rank: float | None = None
    delta: dict[str, Any] | None = None
    tree_items: list[dict[str, Any]] | None = None
    tree_ops: list[dict[str, Any]] | None = None


class ImportPrototypeRequest(BaseModel):
    nodes: list[dict[str, Any]] = Field(default_factory=list)
    buffer: list[dict[str, Any]] = Field(default_factory=list)
    replace: bool = False


class CreateNoteRequest(BaseModel):
    parent_id: str | None = None
    text: str = ""
    title: str = ""
    notes: str = ""
    url: str = ""
    uri: str = ""
    metadata: dict[str, Any] = Field(default_factory=dict)
    style: dict[str, Any] = Field(default_factory=dict)
    prepend: bool = False


class UpdateNoteRequest(BaseModel):
    parent_id: str | None = None
    text: str | None = None
    title: str | None = None
    url: str | None = None
    uri: str | None = None
    metadata: dict[str, Any] | None = None
    style: dict[str, Any] | None = None
    rank: float | None = None


class CreateCommentRequest(BaseModel):
    parent_id: str
    body: str
    author: str = ""


class UpdateCommentRequest(BaseModel):
    body: str


class T3ThreadStateActionRequest(BaseModel):
    action: str
    snoozed_until: str | None = None


class T3ThreadRenameRequest(BaseModel):
    title: str = ""
    random_name: bool = False


class T3ForkThreadRequest(BaseModel):
    title: str | None = None
    target_item_id: str | None = None
    add_to_buffer: bool = False
    notify: bool = False


class T3PromptRequest(BaseModel):
    text: str


class T3PermissionRequest(BaseModel):
    request_id: str
    approved: bool
    note: str = ""


class T3OpenThreadRequest(BaseModel):
    environment_id: str | None = None


class OpenLocalDocRequest(BaseModel):
    uri: str
    mode: Literal["gr", "vscode"] = "gr"


class DeleteLocalDocRequest(BaseModel):
    uri: str


class PickLocalDocRequest(BaseModel):
    start_dir: str | None = None


class SetProjectWorkspaceRequest(BaseModel):
    repo_path: str | None = None
    worktrees_base_dir: str | None = None


class CreateWorktreeRequest(BaseModel):
    branch: str
    base_ref: str | None = None
    worktree_path: str | None = None
    bind_issue_id: str | None = None


class BindIssueWorktreeRequest(BaseModel):
    slot_id: str | None = None


class DispatchIssueRequest(BaseModel):
    kind: str
    force: bool = False


class ReorderQueueRequest(BaseModel):
    index: int
