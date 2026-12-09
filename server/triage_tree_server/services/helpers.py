"""Shared normalization and formatting helpers for storage domain services."""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

from triage_tree_server.model import Folder, Note, TaskItem, TreeNode
from triage_tree_server.t3_uri import normalize_resource_uri, parse_t3_thread_uri


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def is_human_assignee(uri: str | None) -> bool:
    return (uri or "").strip().lower() == "user:me"


def clean_str_metadata(raw: dict[str, Any] | None) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    return {str(k): str(v) for k, v in raw.items() if v is not None}


def normalize_importance(value: Any) -> float | None:
    """Normalize an importance value: None or <= 0 means unset (None); positive values clamp to [0.0001, 1000.0]."""
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num <= 0:
        return None
    return round(max(0.0001, min(1000.0, num)), 4)


def clamp_tomatoes(value: Any) -> int:
    if isinstance(value, bool) or value is None:
        return 0
    try:
        n = int(round(float(value)))
    except (TypeError, ValueError):
        return 0
    return max(0, min(999, n))


def node_display_title(node: TreeNode) -> str:
    if isinstance(node, (Folder, TaskItem)):
        return node.title
    if isinstance(node, Note):
        first = node.text.splitlines()[0].strip() if node.text else ""
        return first or node.url or node.id
    return node.id


def same_agent_uri(
    a_uri: str,
    b_uri: str,
    *,
    local_environment_id: str | None = None,
) -> bool:
    a_norm = (
        normalize_resource_uri(a_uri, local_environment_id=local_environment_id)
        if a_uri
        else ""
    )
    b_norm = (
        normalize_resource_uri(b_uri, local_environment_id=local_environment_id)
        if b_uri
        else ""
    )
    if not a_norm or not b_norm:
        return False
    if a_norm == b_norm:
        return True
    a_ref = parse_t3_thread_uri(a_norm)
    b_ref = parse_t3_thread_uri(b_norm)
    if a_ref is not None and b_ref is not None and a_ref.thread_id == b_ref.thread_id:
        if not a_ref.environment_id or not b_ref.environment_id:
            return True
        return a_ref.environment_id == b_ref.environment_id
    return False
