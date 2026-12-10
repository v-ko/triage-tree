"""Structured Buffer capture parsing and nested tree routing.

Supports routing plain-text Buffer captures directly into the tree using colon-delimited
folder paths and optional bracketed state tags, e.g.:

    TriageTree:UI: Fix focus ring [ready]; Keep contrast subtle
    TriageTree:UI:Modals: [in-progress] Close on Escape [hot]
    SivKit: Fix sync; Preserve extra; semicolons
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from sivkit.storage.in_memory_store import InMemoryStore

from triage_tree_server.model import TREE_ROOT_ID, Folder, TreeNode

_LEADING_TAG_RE = re.compile(r"^\[([^\]\n]+)\](?:\s+|$)")
_TRAILING_TAG_RE = re.compile(r"(?:^|\s+)\[([^\]\n]+)\]$")

# Normalized lowercase hyphenated tag -> canonical directive.
_STATE_TAG_DIRECTIVES: dict[str, str] = {
    "draft": "status:",
    "ready": "status:ready",
    "in-progress": "status:in-progress",
    "wip": "status:in-progress",
    "review-needed": "status:review-needed",
    "review": "status:review-needed",
    "qa-needed": "status:qa-needed",
    "qa": "status:qa-needed",
    "done": "status:done",
    "rejected": "status:rejected",
    "frozen": "frozen",
    "hot": "hot",
}


@dataclass(frozen=True)
class ParsedBufferRoute:
    parent_id: str
    title: str
    description: str
    status: str
    frozen: bool
    metadata: dict[str, Any]


def _resolve_state_tag(raw_tag: str) -> str | None:
    normalized = re.sub(r"[\s_]+", "-", raw_tag.strip().lower())
    return _STATE_TAG_DIRECTIVES.get(normalized)


def extract_edge_state_tags(text: str, *, allow_leading: bool = True) -> tuple[str, list[str]]:
    """Strip recognized `[state]` tags from the edges of `text`.

    Bracketed tokens in the middle of the text, unrecognized `[tags]`, or brackets
    attached without whitespace (e.g. `array[done]`, `[ready](url)`) are preserved verbatim.
    """
    remaining = text.strip()
    leading: list[str] = []
    while allow_leading and remaining:
        match = _LEADING_TAG_RE.match(remaining)
        if not match:
            break
        directive = _resolve_state_tag(match.group(1))
        if directive is None:
            break
        leading.append(directive)
        remaining = remaining[match.end() :].lstrip()

    trailing_rev: list[str] = []
    while remaining:
        match = _TRAILING_TAG_RE.search(remaining)
        if not match:
            break
        directive = _resolve_state_tag(match.group(1))
        if directive is None:
            break
        trailing_rev.append(directive)
        remaining = remaining[: match.start()].rstrip()

    return remaining, leading + list(reversed(trailing_rev))


def _is_active_tree_destination(store: InMemoryStore, node: TreeNode) -> bool:
    seen: set[str] = set()
    cur: TreeNode = node
    while cur.id not in seen and not getattr(cur, "archived_at", None):
        if cur.parent_id == TREE_ROOT_ID:
            return True
        seen.add(cur.id)
        parent = store.find_one(id=cur.parent_id)
        if not isinstance(parent, TreeNode):
            break
        cur = parent
    return False


def _resolve_root_destination(store: InMemoryStore, segment_name: str) -> Folder | None:
    """Resolve the first path segment to a unique active tree Project, or fallback to a unique root Folder."""
    projects = [
        folder
        for folder in store.find(type=Folder)
        if isinstance(folder, Folder)
        and folder.is_project
        and folder.title.strip().casefold() == segment_name
        and _is_active_tree_destination(store, folder)
    ]
    if len(projects) == 1:
        return projects[0]
    if len(projects) > 1:
        return None

    root_folders = [
        folder
        for folder in store.find(type=Folder, parent_id=TREE_ROOT_ID)
        if isinstance(folder, Folder)
        and not folder.archived_at
        and folder.title.strip().casefold() == segment_name
    ]
    if len(root_folders) == 1:
        return root_folders[0]
    return None


def parse_buffer_route(
    store: InMemoryStore,
    text: str,
    *,
    metadata: dict[str, Any] | None = None,
) -> ParsedBufferRoute | None:
    """Parse a structured Buffer capture into a destination folder, clean title/description, and state."""
    first_segment, colon, remaining = text.strip().partition(":")
    if not colon or ";" in first_segment or "\n" in first_segment:
        return None

    first_name = first_segment.strip().casefold()
    if not first_name:
        return None

    current = _resolve_root_destination(store, first_name)
    if current is None:
        return None

    # Greedily descend through matching direct child folders (`Project:Folder:Subfolder: ...`).
    while True:
        segment, next_colon, next_remaining = remaining.partition(":")
        if not next_colon or ";" in segment or "\n" in segment:
            break
        seg_name = segment.strip().casefold()
        if not seg_name:
            break
        child_folders = [
            folder
            for folder in store.find(type=Folder, parent_id=current.id)
            if isinstance(folder, Folder)
            and not folder.archived_at
            and folder.title.strip().casefold() == seg_name
        ]
        if len(child_folders) == 1:
            current = child_folders[0]
            remaining = next_remaining
            continue
        if len(child_folders) > 1:
            return None
        break

    raw_title, _, raw_description = remaining.partition(";")
    clean_title, title_tags = extract_edge_state_tags(raw_title)
    if not clean_title:
        return None

    clean_description, desc_tags = extract_edge_state_tags(raw_description, allow_leading=False)

    status = ""
    frozen = False
    next_metadata: dict[str, Any] = dict(metadata) if metadata else {}

    for directive in title_tags + desc_tags:
        if directive.startswith("status:"):
            status = directive.split(":", 1)[1]
            frozen = False
        elif directive == "frozen":
            frozen = True
            status = ""
            next_metadata.pop("hot", None)
        elif directive == "hot":
            next_metadata["hot"] = "true"
            frozen = False

    return ParsedBufferRoute(
        parent_id=current.id,
        title=clean_title,
        description=clean_description,
        status=status,
        frozen=frozen,
        metadata=next_metadata,
    )
