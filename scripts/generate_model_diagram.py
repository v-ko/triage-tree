#!/usr/bin/env python3
"""Generate an editable uncompressed .drawio UML diagram from TriageTree's SivKit models.

Usage:
    /sync/projects/misli/dev_venv/bin/python scripts/generate_model_diagram.py
    /sync/projects/misli/dev_venv/bin/python scripts/generate_model_diagram.py --out docs/domain-model.drawio
"""

from __future__ import annotations

import argparse
import html
import sys
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import attrs
from sivkit.libs.model import Entity

# Allow running directly from repo root or scripts/ without PYTHONPATH tweaks.
REPO_ROOT = Path(__file__).resolve().parent.parent
SERVER_DIR = REPO_ROOT / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import triage_tree_server.model as model_pkg  # noqa: E402


@dataclass(frozen=True)
class GroupSpec:
    id: str
    title: str
    x: int
    y: int
    w: int
    h: int
    fill: str
    stroke: str
    font_color: str = "#1e293b"
    dashed: bool = False


@dataclass(frozen=True)
class ClassPlacement:
    cls: type[Entity]
    x: int
    y: int
    w: int
    fill: str
    stroke: str
    stereotype: str = ""
    id_pattern: str = ""
    field_notes: dict[str, str] | None = None
    warn_fields: frozenset[str] = frozenset()


@dataclass(frozen=True)
class RootPill:
    id: str
    label: str
    x: int
    y: int
    w: int = 190
    h: int = 34


@dataclass(frozen=True)
class EdgeSpec:
    id: str
    source: str
    target: str
    label: str
    kind: str  # "extends" | "parent" | "ref" | "warn"
    exit_x: float | None = None
    exit_y: float | None = None
    entry_x: float | None = None
    entry_y: float | None = None
    waypoints: tuple[tuple[int, int], ...] = ()


def _format_type(tp: Any) -> str:
    if isinstance(tp, str):
        return tp
    if isinstance(tp, type):
        return tp.__name__
    return str(tp).replace("typing.", "")


def _own_fields(cls: type[Entity]) -> list[tuple[str, str]]:
    """Return fields declared directly on `cls` (excluding inherited base fields)."""
    base_names: set[str] = set()
    for base in cls.__bases__:
        if attrs.has(base):
            base_names.update(f.name for f in attrs.fields(base))
    return [
        (f.name, _format_type(f.type))
        for f in attrs.fields(cls)
        if f.name not in base_names
    ]


def _render_class_fields_html(placement: ClassPlacement) -> tuple[str, int]:
    """Return HTML body for a class's fields and computed body height."""
    lines: list[str] = []
    notes = placement.field_notes or {}

    if placement.id_pattern:
        lines.append(
            f'<span style="color:#64748b"><i>id = {html.escape(placement.id_pattern)}</i></span>'
        )

    fields = (
        [(f.name, _format_type(f.type)) for f in attrs.fields(Entity)]
        if placement.cls is Entity
        else _own_fields(placement.cls)
    )

    for fname, ftype in fields:
        esc_name = html.escape(fname)
        esc_type = html.escape(ftype)
        note = notes.get(fname, "")
        note_html = (
            f' <span style="color:#64748b">// {html.escape(note)}</span>' if note else ""
        )
        if fname in placement.warn_fields:
            lines.append(
                f'<span style="color:#b91c1c"><b>{esc_name}</b>: {esc_type}'
                f"{' // ' + html.escape(note) if note else ''}</span>"
            )
        else:
            lines.append(f"<b>{esc_name}</b>: {esc_type}{note_html}")

    body_html = "<br/>".join(lines) if lines else "<i>(no own fields)</i>"
    line_height = 17
    body_h = max(36, len(lines) * line_height + 16)
    return body_html, body_h


def _add_cell(
    root: ET.Element,
    *,
    cell_id: str,
    value: str = "",
    style: str = "",
    parent: str = "1",
    vertex: bool = False,
    edge: bool = False,
    source: str | None = None,
    target: str | None = None,
    geometry: dict[str, Any] | None = None,
    waypoints: tuple[tuple[int, int], ...] = (),
) -> ET.Element:
    attrs_dict: dict[str, str] = {"id": cell_id, "parent": parent}
    if value:
        attrs_dict["value"] = value
    if style:
        attrs_dict["style"] = style
    if vertex:
        attrs_dict["vertex"] = "1"
    if edge:
        attrs_dict["edge"] = "1"
    if source:
        attrs_dict["source"] = source
    if target:
        attrs_dict["target"] = target

    cell = ET.SubElement(root, "mxCell", attrs_dict)
    if geometry is not None:
        geo_attrs = {k: str(v) for k, v in geometry.items()}
        geo_attrs["as"] = "geometry"
        geo_el = ET.SubElement(cell, "mxGeometry", geo_attrs)
        if waypoints:
            arr = ET.SubElement(geo_el, "Array", {"as": "points"})
            for px, py in waypoints:
                ET.SubElement(arr, "mxPoint", {"x": str(px), "y": str(py)})
    return cell


def build_diagram_xml() -> str:
    mxfile = ET.Element(
        "mxfile",
        {
            "host": "triage-tree-model-generator",
            "modified": "2026-12-17T00:00:00.000Z",
            "agent": "generate_model_diagram.py",
            "version": "24.0.0",
            "type": "device",
        },
    )
    diagram = ET.SubElement(
        mxfile, "diagram", {"id": "triage-tree-domain-model", "name": "Domain Model"}
    )
    graph_model = ET.SubElement(
        diagram,
        "mxGraphModel",
        {
            "dx": "1420",
            "dy": "900",
            "grid": "1",
            "gridSize": "10",
            "guides": "1",
            "tooltips": "1",
            "connect": "1",
            "arrows": "1",
            "fold": "1",
            "page": "0",
            "pageScale": "1",
            "pageWidth": "1920",
            "pageHeight": "1450",
            "math": "0",
            "shadow": "0",
            "background": "#ffffff",
        },
    )
    root = ET.SubElement(graph_model, "root")
    ET.SubElement(root, "mxCell", {"id": "0"})
    ET.SubElement(root, "mxCell", {"id": "1", "parent": "0"})

    # --- Header & Legend ---
    _add_cell(
        root,
        cell_id="header_banner",
        value=(
            "<b>TriageTree — SivKit Domain Model (Current State)</b><br/>"
            "<span style='font-size:11px;color:#475569'>"
            "Solid hollow-triangle = extends &nbsp;|&nbsp; "
            "<span style='color:#2563eb'>Blue solid</span> = parent_id containment &nbsp;|&nbsp; "
            "<span style='color:#7c3aed'>Purple dashed</span> = ID reference &nbsp;|&nbsp; "
            "<span style='color:#dc2626'><b>Red dashed</b></span> = weak string link / no delete cascade (issue tflsfwi3)"
            "</span>"
        ),
        style=(
            "rounded=1;whiteSpace=wrap;html=1;align=left;verticalAlign=middle;"
            "spacingLeft=16;spacingRight=16;fillColor=#f8fafc;strokeColor=#cbd5e1;"
            "fontSize=15;fontColor=#0f172a;"
        ),
        vertex=True,
        geometry={"x": 40, "y": 20, "width": 1845, "height": 58},
    )

    # --- Domain Group Containers (rendered first so they stay in back) ---
    groups = [
        GroupSpec(
            id="grp_base",
            title="SivKit Base Hierarchy",
            x=40,
            y=100,
            w=540,
            h=160,
            fill="#f8fafc",
            stroke="#94a3b8",
        ),
        GroupSpec(
            id="grp_roots",
            title="Virtual Root parent_id Constants",
            x=610,
            y=100,
            w=1275,
            h=160,
            fill="#f8fafc",
            stroke="#94a3b8",
            dashed=True,
        ),
        GroupSpec(
            id="grp_core",
            title="Core Tree Domain (Exportable Issue Model)",
            x=40,
            y=290,
            w=1055,
            h=575,
            fill="#eff6ff",
            stroke="#93c5fd",
            font_color="#1d4ed8",
        ),
        GroupSpec(
            id="grp_kanban",
            title="Kanban Board (Current Model — Issue tflsfwi3)",
            x=1120,
            y=290,
            w=440,
            h=575,
            fill="#fef2f2",
            stroke="#fca5a5",
            font_color="#b91c1c",
        ),
        GroupSpec(
            id="grp_meta",
            title="Suggestions, Stats & Config",
            x=1585,
            y=290,
            w=300,
            h=575,
            fill="#f5f3ff",
            stroke="#c4b5fd",
            font_color="#6d28d9",
        ),
        GroupSpec(
            id="grp_agents",
            title="Agents & T3 Threads",
            x=40,
            y=895,
            w=665,
            h=465,
            fill="#ecfdf5",
            stroke="#6ee7b7",
            font_color="#047857",
        ),
        GroupSpec(
            id="grp_worktrees",
            title="Worktrees & Lock Queue (Machine-Local)",
            x=730,
            y=895,
            w=1155,
            h=465,
            fill="#fffbeb",
            stroke="#fcd34d",
            font_color="#b45309",
        ),
    ]

    for g in groups:
        dash_style = "dashed=1;dashPattern=6 4;" if g.dashed else ""
        _add_cell(
            root,
            cell_id=g.id,
            value=f"<b>{html.escape(g.title)}</b>",
            style=(
                f"rounded=1;arcSize=4;whiteSpace=wrap;html=1;align=left;verticalAlign=top;"
                f"spacingLeft=12;spacingTop=8;fillColor={g.fill};strokeColor={g.stroke};"
                f"fontColor={g.font_color};fontSize=12;{dash_style}container=0;"
            ),
            vertex=True,
            geometry={"x": g.x, "y": g.y, "width": g.w, "height": g.h},
        )

    # --- Virtual Root Pills ---
    root_pills = [
        RootPill("root_tree", model_pkg.TREE_ROOT_ID, 650, 165, 195),
        RootPill("root_buffer", model_pkg.BUFFER_ROOT_ID, 895, 165, 195),
        RootPill("root_unplaced", model_pkg.UNPLACED_AGENTS_ROOT_ID, 1125, 165, 225),
        RootPill("root_kanban", model_pkg.KANBAN_ROOT_ID, 1385, 165, 200),
        RootPill("root_suggestions", model_pkg.SUGGESTIONS_ROOT_ID, 1620, 165, 220),
    ]
    for pill in root_pills:
        _add_cell(
            root,
            cell_id=pill.id,
            value=f"<b>{html.escape(pill.label)}</b>",
            style=(
                "rounded=1;arcSize=50;whiteSpace=wrap;html=1;fillColor=#ffffff;"
                "strokeColor=#64748b;fontColor=#334155;fontFamily=monospace;fontSize=11;"
            ),
            vertex=True,
            geometry={"x": pill.x, "y": pill.y, "width": pill.w, "height": pill.h},
        )

    # --- Entity Classes (introspected dynamically from Python model classes) ---
    placements = [
        ClassPlacement(
            cls=Entity,
            x=65,
            y=145,
            w=215,
            fill="#e2e8f0",
            stroke="#475569",
            stereotype="sivkit base",
        ),
        ClassPlacement(
            cls=model_pkg.TreeNode,
            x=330,
            y=145,
            w=225,
            fill="#e2e8f0",
            stroke="#475569",
            stereotype="abstract",
        ),
        ClassPlacement(
            cls=model_pkg.Folder,
            x=65,
            y=340,
            w=295,
            fill="#dbeafe",
            stroke="#2563eb",
            stereotype="Folder | Project | Periodic",
            field_notes={
                "depends_on": "node IDs",
            },
        ),
        ClassPlacement(
            cls=model_pkg.TaskItem,
            x=440,
            y=340,
            w=295,
            fill="#bfdbfe",
            stroke="#1d4ed8",
            stereotype="Issue / Task",
            field_notes={
                "depends_on": "node IDs",
            },
        ),
        ClassPlacement(
            cls=model_pkg.Note,
            x=815,
            y=340,
            w=255,
            fill="#e0f2fe",
            stroke="#0284c7",
            stereotype="Buffer / Tree / Ref",
            field_notes={
                "content": "{text, url}",
            },
        ),
        ClassPlacement(
            cls=model_pkg.Comment,
            x=815,
            y=595,
            w=255,
            fill="#e0f2fe",
            stroke="#0284c7",
            stereotype="attached comment",
        ),
        # Kanban
        ClassPlacement(
            cls=model_pkg.KanbanColumn,
            x=1150,
            y=340,
            w=255,
            fill="#fee2e2",
            stroke="#dc2626",
            stereotype="Board Column",
        ),
        ClassPlacement(
            cls=model_pkg.KanbanCard,
            x=1150,
            y=505,
            w=375,
            fill="#fecaca",
            stroke="#dc2626",
            stereotype="Linked OR Standalone",
            field_notes={
                "title": "snapshot copy of TaskItem.title",
                "notes": '"task:<id>" string link!',
            },
            warn_fields=frozenset({"title", "notes"}),
        ),
        # Meta / Config
        ClassPlacement(
            cls=model_pkg.Suggestion,
            x=1610,
            y=340,
            w=250,
            fill="#ede9fe",
            stroke="#7c3aed",
            stereotype="SivKit Delta",
        ),
        ClassPlacement(
            cls=model_pkg.OrgActivityStats,
            x=1610,
            y=515,
            w=250,
            fill="#ede9fe",
            stroke="#7c3aed",
            stereotype="singleton",
            id_pattern=model_pkg.ORG_STATS_ID,
        ),
        ClassPlacement(
            cls=model_pkg.UserSettings,
            x=1610,
            y=660,
            w=250,
            fill="#ede9fe",
            stroke="#7c3aed",
            stereotype="ConfigStore singleton",
            id_pattern=model_pkg.USER_SETTINGS_ID,
        ),
        # Agents
        ClassPlacement(
            cls=model_pkg.Agent,
            x=65,
            y=945,
            w=260,
            fill="#d1fae5",
            stroke="#059669",
            stereotype="Agent base",
        ),
        ClassPlacement(
            cls=model_pkg.T3Thread,
            x=395,
            y=945,
            w=285,
            fill="#a7f3d0",
            stroke="#047857",
            stereotype="id = t3 thread_id",
        ),
        # Worktrees
        ClassPlacement(
            cls=model_pkg.ProjectWorkspace,
            x=755,
            y=945,
            w=295,
            fill="#fef3c7",
            stroke="#d97706",
            id_pattern="ws:<project_folder_id>",
        ),
        ClassPlacement(
            cls=model_pkg.WorktreeSlot,
            x=1100,
            y=945,
            w=335,
            fill="#fde68a",
            stroke="#b45309",
            id_pattern="wt:<project_id>:primary | ...",
            field_notes={
                "active_issue_id": "lock -> TaskItem",
            },
        ),
        ClassPlacement(
            cls=model_pkg.IssueWorktreeBinding,
            x=1530,
            y=945,
            w=310,
            fill="#fef3c7",
            stroke="#d97706",
            id_pattern="iwb:<issue_id>",
            field_notes={
                "issue_id": "-> TaskItem",
            },
        ),
        ClassPlacement(
            cls=model_pkg.QueuedAction,
            x=1530,
            y=1110,
            w=310,
            fill="#fef3c7",
            stroke="#d97706",
            field_notes={
                "issue_id": "-> TaskItem",
                "agent_id": "-> Agent",
            },
        ),
    ]

    for pl in placements:
        cls_name = pl.cls.__name__
        cell_id = f"cls_{cls_name}"
        header_h = 40 if pl.stereotype else 28
        stereo = (
            f"<span style='font-size:10px;font-weight:normal;color:#475569'>«{html.escape(pl.stereotype)}»</span><br/>"
            if pl.stereotype
            else ""
        )
        body_html, body_h = _render_class_fields_html(pl)
        total_h = header_h + body_h

        _add_cell(
            root,
            cell_id=cell_id,
            value=f"{stereo}<b>{html.escape(cls_name)}</b>",
            style=(
                f"swimlane;fontStyle=0;align=center;verticalAlign=middle;childLayout=stackLayout;"
                f"horizontal=1;startSize={header_h};horizontalStack=0;resizeParent=1;"
                f"resizeParentMax=0;resizeLast=0;collapsible=1;marginBottom=0;whiteSpace=wrap;"
                f"html=1;rounded=1;arcSize=6;fillColor={pl.fill};strokeColor={pl.stroke};"
                f"fontColor=#0f172a;fontSize=12;"
            ),
            vertex=True,
            geometry={"x": pl.x, "y": pl.y, "width": pl.w, "height": total_h},
        )
        _add_cell(
            root,
            cell_id=f"{cell_id}_fields",
            value=body_html,
            style=(
                "text;html=1;align=left;verticalAlign=top;spacingLeft=8;spacingRight=8;"
                "spacingTop=5;spacingBottom=5;whiteSpace=wrap;overflow=hidden;"
                "strokeColor=none;fillColor=#ffffff;fontFamily=monospace;fontSize=11;"
                "fontColor=#1e293b;"
            ),
            parent=cell_id,
            vertex=True,
            geometry={"y": header_h, "width": pl.w, "height": body_h},
        )

    # --- Issue tflsfwi3 Callout Note inside Kanban Group ---
    _add_cell(
        root,
        cell_id="note_kanban_bug",
        value=(
            "<b>Problem (tflsfwi3):</b><br/>"
            "1. Link smuggled in free-text <code>notes=\"task:&lt;id&gt;\"</code><br/>"
            "2. <code>removeSubtree()</code> &amp; MCP delete skip KanbanCard<br/>"
            "3. Archive &amp; Tree/MCP <code>done</code> leave stale cards<br/>"
            "4. Random ID → 1:1 uniqueness only client-checked<br/>"
            "5. Conflates issue placement vs standalone card"
        ),
        style=(
            "shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;size=14;"
            "align=left;verticalAlign=top;spacingLeft=8;spacingTop=6;spacingRight=8;"
            "fillColor=#fff1f2;strokeColor=#e11d48;fontColor=#881337;fontSize=11;"
        ),
        vertex=True,
        geometry={"x": 1150, "y": 680, "width": 375, "height": 155},
    )

    # --- Edges (Inheritance, parent_id Containment, Foreign-Key Refs, Bug Link) ---
    edges = [
        # Inheritance
        EdgeSpec("edge_treenode_extends", "cls_TreeNode", "cls_Entity", "extends", "extends", exit_x=0, exit_y=0.5, entry_x=1, entry_y=0.5),
        EdgeSpec("edge_folder_extends", "cls_Folder", "cls_TreeNode", "extends", "extends", exit_x=0.5, exit_y=0, entry_x=0.3, entry_y=1),
        EdgeSpec("edge_taskitem_extends", "cls_TaskItem", "cls_TreeNode", "extends", "extends", exit_x=0.25, exit_y=0, entry_x=0.6, entry_y=1),
        EdgeSpec("edge_note_extends", "cls_Note", "cls_TreeNode", "extends", "extends", exit_x=0.2, exit_y=0, entry_x=0.85, entry_y=1, waypoints=((866, 275), (521, 275))),
        EdgeSpec("edge_t3thread_extends", "cls_T3Thread", "cls_Agent", "extends", "extends", exit_x=0, exit_y=0.25, entry_x=1, entry_y=0.5),
        # Core Tree parent_id containment
        EdgeSpec("edge_folder_root", "cls_Folder", "root_tree", "parent_id", "parent", exit_x=0.75, exit_y=0, entry_x=0.2, entry_y=1, waypoints=((286, 255), (679, 255))),
        EdgeSpec("edge_folder_self", "cls_Folder", "cls_Folder", "parent_id (nesting)", "parent", exit_x=0.15, exit_y=1, entry_x=0.45, entry_y=1, waypoints=((109, 745), (198, 745))),
        EdgeSpec("edge_taskitem_parent", "cls_TaskItem", "cls_Folder", "parent_id", "parent", exit_x=0, exit_y=0.25, entry_x=1, entry_y=0.22),
        EdgeSpec("edge_note_parent", "cls_Note", "root_buffer", "parent_id (Buffer | Tree)", "parent", exit_x=0.5, exit_y=0, entry_x=0.5, entry_y=1),
        EdgeSpec("edge_comment_parent", "cls_Comment", "cls_TaskItem", "parent_id\n(TreeNode)", "parent", exit_x=0, exit_y=0.5, entry_x=1, entry_y=0.85),
        # Dependencies
        EdgeSpec("edge_taskitem_deps", "cls_TaskItem", "cls_Folder", "depends_on[]", "ref", exit_x=0, exit_y=0.6, entry_x=1, entry_y=0.52),
        # Kanban
        EdgeSpec("edge_kanban_col_root", "cls_KanbanColumn", "root_kanban", "parent_id", "parent", exit_x=0.5, exit_y=0, entry_x=0.5, entry_y=1),
        EdgeSpec("edge_kanban_card_col", "cls_KanbanCard", "cls_KanbanColumn", "parent_id (0..N)", "parent", exit_x=0.35, exit_y=0, entry_x=0.5, entry_y=1),
        EdgeSpec(
            "edge_kanban_card_task_warn",
            "cls_KanbanCard",
            "cls_TaskItem",
            'notes = "task:<id>" (weak ref, NO cascade)',
            "warn",
            exit_x=0,
            exit_y=0.4,
            entry_x=1,
            entry_y=0.66,
            waypoints=((1110, 560), (1110, 548), (765, 548)),
        ),
        # Suggestions
        EdgeSpec("edge_suggestion_root", "cls_Suggestion", "root_suggestions", "parent_id", "parent", exit_x=0.5, exit_y=0, entry_x=0.5, entry_y=1),
        # Agents
        EdgeSpec("edge_agent_folder", "cls_Agent", "cls_Folder", "parent_id (0..N lobby)", "parent", exit_x=0.3, exit_y=0, entry_x=0.55, entry_y=1),
        EdgeSpec("edge_agent_taskitem", "cls_Agent", "cls_TaskItem", "parent_id (0..1 assigned)", "parent", exit_x=0.7, exit_y=0, entry_x=0.25, entry_y=1, waypoints=((247, 835), (514, 835))),
        # Worktrees
        EdgeSpec("edge_ws_folder", "cls_ProjectWorkspace", "cls_Folder", "parent_id (1:1 Project)", "parent", exit_x=0.25, exit_y=0, entry_x=0.85, entry_y=1, waypoints=((829, 845), (316, 845))),
        EdgeSpec("edge_slot_folder", "cls_WorktreeSlot", "cls_Folder", "parent_id (1..N per Project)", "parent", exit_x=0.2, exit_y=0, entry_x=0.95, entry_y=1, waypoints=((1167, 875), (345, 875))),
        EdgeSpec("edge_slot_active_issue", "cls_WorktreeSlot", "cls_TaskItem", "active_issue_id (lock)", "ref", exit_x=0.05, exit_y=0, entry_x=0.75, entry_y=1, waypoints=((1117, 815), (661, 815))),
        EdgeSpec("edge_iwb_slot", "cls_IssueWorktreeBinding", "cls_WorktreeSlot", "parent_id", "parent", exit_x=0, exit_y=0.5, entry_x=1, entry_y=0.18),
        EdgeSpec("edge_qa_slot", "cls_QueuedAction", "cls_WorktreeSlot", "parent_id\n(FIFO)", "parent", exit_x=0, exit_y=0.5, entry_x=1, entry_y=0.75),
        EdgeSpec("edge_iwb_issue", "cls_IssueWorktreeBinding", "cls_TaskItem", "issue_id", "ref", exit_x=0.5, exit_y=0, entry_x=0.9, entry_y=1, waypoints=((1685, 882), (705, 882))),
        EdgeSpec("edge_qa_agent", "cls_QueuedAction", "cls_Agent", "agent_id", "ref", exit_x=0.5, exit_y=1, entry_x=0.5, entry_y=1, waypoints=((1685, 1330), (195, 1330))),
    ]

    style_by_kind = {
        "extends": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "endArrow=block;endFill=0;endSize=10;strokeColor=#475569;strokeWidth=1.5;"
            "fontColor=#475569;fontSize=10;labelBackgroundColor=#ffffff;"
        ),
        "parent": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "endArrow=open;endFill=0;strokeColor=#2563eb;strokeWidth=1.5;"
            "fontColor=#1d4ed8;fontSize=10;labelBackgroundColor=#ffffff;"
        ),
        "ref": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "dashed=1;dashPattern=6 4;endArrow=open;endFill=0;strokeColor=#7c3aed;strokeWidth=1.5;"
            "fontColor=#6d28d9;fontSize=10;labelBackgroundColor=#ffffff;"
        ),
        "warn": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "dashed=1;dashPattern=8 4;endArrow=classic;endFill=1;strokeColor=#dc2626;strokeWidth=2.5;"
            "fontColor=#b91c1c;fontStyle=1;fontSize=11;labelBackgroundColor=#fef2f2;"
        ),
    }

    for edge in edges:
        parts = [style_by_kind[edge.kind]]
        if edge.exit_x is not None:
            parts.append(f"exitX={edge.exit_x};exitY={edge.exit_y};exitDx=0;exitDy=0;")
        if edge.entry_x is not None:
            parts.append(f"entryX={edge.entry_x};entryY={edge.entry_y};entryDx=0;entryDy=0;")
        _add_cell(
            root,
            cell_id=edge.id,
            value=html.escape(edge.label),
            style="".join(parts),
            edge=True,
            source=edge.source,
            target=edge.target,
            geometry={"relative": "1"},
            waypoints=edge.waypoints,
        )

    _add_proposed_rebuild_panel(root, ox=1970)

    ET.indent(mxfile, space="  ")
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(mxfile, encoding="unicode") + "\n"


def _add_proposed_class(
    root: ET.Element,
    *,
    cell_id: str,
    name: str,
    stereotype: str,
    fields: list[tuple[str, str, str]],  # (name, type, tag: "" | "new" | "moved" | "note:<text>")
    x: int,
    y: int,
    w: int,
    fill: str,
    stroke: str,
    id_pattern: str = "",
) -> int:
    """Render a proposed UML class box and return its total height."""
    header_h = 40 if stereotype else 28
    stereo = (
        f"<span style='font-size:10px;font-weight:normal;color:#475569'>«{html.escape(stereotype)}»</span><br/>"
        if stereotype
        else ""
    )
    lines: list[str] = []
    if id_pattern:
        lines.append(
            f'<span style="color:#64748b"><i>id = {html.escape(id_pattern)}</i></span>'
        )
    for fname, ftype, tag in fields:
        en = html.escape(fname)
        et = html.escape(ftype)
        if tag.startswith("new:"):
            note = html.escape(tag[4:])
            lines.append(
                f'<span style="color:#15803d"><b>+ {en}</b>: {et} <i>// {note}</i></span>'
            )
        elif tag == "new":
            lines.append(f'<span style="color:#15803d"><b>+ {en}</b>: {et}</span>')
        elif tag.startswith("note:"):
            note = html.escape(tag[5:])
            lines.append(
                f'<b>{en}</b>: {et} <span style="color:#64748b">// {note}</span>'
            )
        else:
            lines.append(f"<b>{en}</b>: {et}")

    body_html = "<br/>".join(lines) if lines else "<i>(no own fields)</i>"
    body_h = max(36, len(lines) * 17 + 16)
    total_h = header_h + body_h

    _add_cell(
        root,
        cell_id=cell_id,
        value=f"{stereo}<b>{html.escape(name)}</b>",
        style=(
            f"swimlane;fontStyle=0;align=center;verticalAlign=middle;childLayout=stackLayout;"
            f"horizontal=1;startSize={header_h};horizontalStack=0;resizeParent=1;"
            f"resizeParentMax=0;resizeLast=0;collapsible=1;marginBottom=0;whiteSpace=wrap;"
            f"html=1;rounded=1;arcSize=6;fillColor={fill};strokeColor={stroke};"
            f"fontColor=#0f172a;fontSize=12;"
        ),
        vertex=True,
        geometry={"x": x, "y": y, "width": w, "height": total_h},
    )
    _add_cell(
        root,
        cell_id=f"{cell_id}_fields",
        value=body_html,
        style=(
            "text;html=1;align=left;verticalAlign=top;spacingLeft=8;spacingRight=8;"
            "spacingTop=5;spacingBottom=5;whiteSpace=wrap;overflow=hidden;"
            "strokeColor=none;fillColor=#ffffff;fontFamily=monospace;fontSize=11;"
            "fontColor=#1e293b;"
        ),
        parent=cell_id,
        vertex=True,
        geometry={"y": header_h, "width": w, "height": body_h},
    )
    return total_h


def _add_proposed_rebuild_panel(root: ET.Element, *, ox: int) -> None:
    """Add a second side-by-side diagram proposing a clean domain model rebuild."""
    # Vertical divider between Current and Proposed panels
    _add_cell(
        root,
        cell_id="divider_current_proposed",
        value="",
        style="line;strokeWidth=2;direction=south;html=1;dashed=1;dashPattern=8 6;strokeColor=#94a3b8;",
        vertex=True,
        geometry={"x": ox - 45, "y": 20, "width": 10, "height": 1340},
    )

    # Proposed Header Banner
    _add_cell(
        root,
        cell_id="p_header_banner",
        value=(
            "<b>TriageTree — Proposed Domain Model Rebuild (3-Store Separation + First-Class Board Placement)</b><br/>"
            "<span style='font-size:11px;color:#065f46'>"
            "1. Drop KanbanCard → <b>board: {column_id, rank} | null</b> on TriageNode &nbsp;|&nbsp; "
            "2. Flat fields + atomic value objects (<code>leeway</code>, <code>recurrence</code>) &nbsp;|&nbsp; "
            "3. Separate <b>Synced Domain</b> vs <b>Machine-Local</b> vs <b>Ephemeral Telemetry</b> stores"
            "</span>"
        ),
        style=(
            "rounded=1;whiteSpace=wrap;html=1;align=left;verticalAlign=middle;"
            "spacingLeft=16;spacingRight=16;fillColor=#ecfdf5;strokeColor=#10b981;"
            "fontSize=15;fontColor=#064e3b;"
        ),
        vertex=True,
        geometry={"x": ox, "y": 20, "width": 1845, "height": 58},
    )

    # --- 3 Top-Level Store Boundaries ---
    proposed_groups = [
        # Store 1: Synced Domain Store (Durable, Portable)
        GroupSpec(
            id="p_store_domain",
            title="STORE 1: Synced Domain Store (Durable, SQLite WAL, Undoable, Portable Across Machines)",
            x=ox,
            y=100,
            w=1845,
            h=765,
            fill="#f0fdf4",
            stroke="#16a34a",
            font_color="#15803d",
        ),
        GroupSpec(
            id="p_grp_base",
            title="Clean Inheritance Hierarchy (No Duplicated Fields)",
            x=ox + 20,
            y=135,
            w=970,
            h=265,
            fill="#ffffff",
            stroke="#86efac",
            font_color="#166534",
        ),
        GroupSpec(
            id="p_grp_board",
            title="Board / Horizon View (Replaces KanbanCard)",
            x=ox + 1040,
            y=135,
            w=425,
            h=265,
            fill="#dcfce7",
            stroke="#22c55e",
            font_color="#15803d",
        ),
        GroupSpec(
            id="p_grp_meta",
            title="Buffer, Suggestions & Stats",
            x=ox + 1490,
            y=135,
            w=335,
            h=705,
            fill="#f5f3ff",
            stroke="#c4b5fd",
            font_color="#6d28d9",
        ),
        GroupSpec(
            id="p_grp_nodes",
            title="Concrete Tree Entities (Minimal Own Fields)",
            x=ox + 20,
            y=415,
            w=1445,
            h=425,
            fill="#eff6ff",
            stroke="#93c5fd",
            font_color="#1d4ed8",
        ),
        # Store 2: Machine-Local Store (Durable locally, never synced/exported)
        GroupSpec(
            id="p_store_local",
            title="STORE 2: Machine-Local Store (Local Paths, Worktree Locks, User Settings — Never Exported)",
            x=ox,
            y=895,
            w=1175,
            h=465,
            fill="#fffbeb",
            stroke="#f59e0b",
            font_color="#b45309",
        ),
        # Store 3: Ephemeral Live Telemetry (In-Memory WS Stream Only — Zero SQLite Churn)
        GroupSpec(
            id="p_store_ephemeral",
            title="STORE 3: Ephemeral Live Telemetry (In-Memory Only — Zero SQLite / Undo Churn)",
            x=ox + 1200,
            y=895,
            w=645,
            h=465,
            fill="#f0f9ff",
            stroke="#0ea5e9",
            font_color="#0369a1",
        ),
    ]

    for g in proposed_groups:
        _add_cell(
            root,
            cell_id=g.id,
            value=f"<b>{html.escape(g.title)}</b>",
            style=(
                f"rounded=1;arcSize=4;whiteSpace=wrap;html=1;align=left;verticalAlign=top;"
                f"spacingLeft=12;spacingTop=8;fillColor={g.fill};strokeColor={g.stroke};"
                f"fontColor={g.font_color};fontSize=12;container=0;"
            ),
            vertex=True,
            geometry={"x": g.x, "y": g.y, "width": g.w, "height": g.h},
        )

    # --- Base Hierarchy ---
    _add_proposed_class(
        root,
        cell_id="p_cls_Entity",
        name="Entity",
        stereotype="sivkit base",
        fields=[("id", "str", ""), ("parent_id", "str", "")],
        x=ox + 40,
        y=175,
        w=195,
        fill="#e2e8f0",
        stroke="#475569",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_TreeNode",
        name="TreeNode",
        stereotype="abstract · ordered in tree/buffer",
        fields=[
            ("rank", "float", ""),
            ("created_at", "str", ""),
            ("private", "bool", "new:shared"),
            ("archived_at", "str | None", "new:shared"),
            ("metadata", "dict[str, str]", "new:shared"),
        ],
        x=ox + 275,
        y=175,
        w=275,
        fill="#e2e8f0",
        stroke="#475569",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_TriageNode",
        name="TriageNode",
        stereotype="abstract · flat fields + atomic value objects",
        fields=[
            ("title", "str", "note:flat (1st-level diff)"),
            ("description", "str", "note:flat (avoid delta bloat)"),
            ("importance", "float | None", ""),
            ("frozen", "bool", ""),
            ("depends_on", "list[str]", "note:pruned centrally"),
            ("leeway", "{until, since} | None", "new:atomic pair"),
            ("board", "{column_id, rank} | None", "new:atomic FK -> BoardColumn"),
        ],
        x=ox + 585,
        y=170,
        w=390,
        fill="#bbf7d0",
        stroke="#16a34a",
    )

    # --- Board / Horizon Column ---
    _add_proposed_class(
        root,
        cell_id="p_cls_BoardColumn",
        name="BoardColumn",
        stereotype="replaces KanbanColumn · no KanbanCard!",
        fields=[
            ("title", "str", "note:Днес / Седмица / Месец"),
            ("rank", "float", ""),
            ("created_at", "str", ""),
        ],
        x=ox + 1065,
        y=170,
        w=380,
        fill="#86efac",
        stroke="#15803d",
    )
    _add_cell(
        root,
        cell_id="p_note_kanban_solved",
        value=(
            "<b>Why this solves tflsfwi3 by construction:</b><br/>"
            "• <code>board = {column_id, rank} | null</code>: atomic, 0 half-null states<br/>"
            "• Deleting a node removes placement automatically (0 orphans)<br/>"
            "• 1:1 item-to-column guaranteed; zero title duplication<br/>"
            "• Quick-add in column creates a real <code>TaskItem</code><br/>"
            "• Deleting column sets <code>board = null</code> in 1 undoable delta"
        ),
        style=(
            "shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;size=14;"
            "align=left;verticalAlign=top;spacingLeft=8;spacingTop=6;spacingRight=8;"
            "fillColor=#f0fdf4;strokeColor=#16a34a;fontColor=#14532d;fontSize=11;"
        ),
        vertex=True,
        geometry={"x": ox + 1065, "y": 286, "width": 380, "height": 106},
    )

    # --- Concrete Tree Entities ---
    _add_proposed_class(
        root,
        cell_id="p_cls_Folder",
        name="Folder",
        stereotype="extends TriageNode · explicit role",
        fields=[
            ("role", '"folder"|"project"|"periodic"', "new:explicit"),
            ("done", "bool", "note:ignored if periodic"),
            ("t3_project_id", "str | None", "note:when project"),
            ("background", "FolderBackground | None", "note:atomic"),
            ("recurrence", "{period, days, anchor} | None", "new:atomic"),
        ],
        x=ox + 40,
        y=460,
        w=375,
        fill="#dbeafe",
        stroke="#2563eb",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_TaskItem",
        name="TaskItem",
        stereotype="extends TriageNode · clean issue core",
        fields=[
            ("status", "IssueStatus", ""),
            ("tomatoes", "int", ""),
            ("human_assignee", "str | None", ""),
            ("last_assignee_name", "str | None", "note:archived"),
            ("external_ref", "ExternalRef | None", "note:atomic"),
        ],
        x=ox + 455,
        y=460,
        w=330,
        fill="#bfdbfe",
        stroke="#1d4ed8",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_Note",
        name="Note",
        stereotype="extends TreeNode · Pamet-aligned payload",
        fields=[
            ("content", "dict[str, Any]", "note:{text, url}"),
            ("style", "dict[str, Any]", "note:Pamet interop"),
            ("modified_at", "str", ""),
        ],
        x=ox + 820,
        y=460,
        w=280,
        fill="#e0f2fe",
        stroke="#0284c7",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_Comment",
        name="Comment",
        stereotype="extends Entity · parent=TreeNode",
        fields=[
            ("body", "str", ""),
            ("author", "str", ""),
            ("created_at", "str", ""),
            ("modified_at", "str", ""),
        ],
        x=ox + 820,
        y=620,
        w=280,
        fill="#e0f2fe",
        stroke="#0284c7",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_AgentPlacement",
        name="AgentPlacement",
        stereotype="extends Entity · durable placement ONLY",
        id_pattern="<t3_thread_id>",
        fields=[
            ("name", "str", ""),
            ("rank", "float", ""),
            ("pending_dispatch", "bool", ""),
            ("snoozed_until", "str | None", ""),
            ("environment_id", "str | None", ""),
            ("t3_project_id", "str | None", ""),
            ("created_at", "str", ""),
        ],
        x=ox + 1135,
        y=460,
        w=310,
        fill="#a7f3d0",
        stroke="#059669",
    )

    # Centralized Integrity Box inside Concrete Tree area
    _add_cell(
        root,
        cell_id="p_note_integrity",
        value=(
            "<b>Single Domain Integrity Service (Server + Store):</b><br/>"
            "One atomic handler for <code>delete_subtree</code>, <code>archive</code>, and <code>delete_column</code>:<br/>"
            "• Deletes descendant <code>TreeNode</code>s + <code>Comment</code>s &amp; rescues <code>AgentPlacement</code>s<br/>"
            "• Prunes dangling <code>depends_on</code> IDs &amp; notifies Local Store to release locks"
        ),
        style=(
            "rounded=1;whiteSpace=wrap;html=1;align=left;verticalAlign=top;"
            "spacingLeft=10;spacingTop=8;spacingRight=10;"
            "fillColor=#eef2ff;strokeColor=#6366f1;fontColor=#312e81;fontSize=11;"
        ),
        vertex=True,
        geometry={"x": ox + 40, "y": 655, "width": 745, "height": 95},
    )
    _add_cell(
        root,
        cell_id="p_note_field_layout",
        value=(
            "<b>SivKit Field-Layout Rule (1st-level diffing):</b> "
            "Keep large/independent fields flat top-level (<code>description</code>, <code>status</code>, <code>importance</code>) for tiny deltas, "
            "conflict-free merges &amp; declarative migrations. Nest ONLY atomic value objects (<code>board</code>, <code>leeway</code>, "
            "<code>recurrence</code>, <code>background</code>, <code>external_ref</code>) or polymorphic slots (<code>Note.content</code>)."
        ),
        style=(
            "rounded=1;whiteSpace=wrap;html=1;align=left;verticalAlign=middle;"
            "spacingLeft=10;spacingRight=10;"
            "fillColor=#f8fafc;strokeColor=#94a3b8;fontColor=#334155;fontSize=11;"
        ),
        vertex=True,
        geometry={"x": ox + 40, "y": 762, "width": 745, "height": 60},
    )

    # --- Meta Group (Store 1 right) ---
    _add_proposed_class(
        root,
        cell_id="p_cls_Suggestion",
        name="Suggestion",
        stereotype="SivKit Delta",
        fields=[
            ("delta_json", "str", ""),
            ("note", "str", ""),
            ("rank", "float", ""),
            ("created_at", "str", ""),
        ],
        x=ox + 1515,
        y=180,
        w=285,
        fill="#ede9fe",
        stroke="#7c3aed",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_OrgStats",
        name="OrgActivityStats",
        stereotype="singleton",
        id_pattern="org-activity-stats",
        fields=[
            ("counts", "dict[str, int]", ""),
            ("last_settled_at", "str | None", ""),
        ],
        x=ox + 1515,
        y=360,
        w=285,
        fill="#ede9fe",
        stroke="#7c3aed",
    )
    _add_cell(
        root,
        cell_id="p_note_roots",
        value=(
            "<b>Virtual Root IDs:</b><br/>"
            "<code>__tree_root__</code> — top-level tree<br/>"
            "<code>__buffer_root__</code> — Notes &amp; Agents<br/>"
            "<code>__board_root__</code> — BoardColumns<br/>"
            "<code>__suggestions_root__</code> — Suggestions<br/>"
            "<code>__unplaced_agents__</code> — dismissed"
        ),
        style=(
            "rounded=1;whiteSpace=wrap;html=1;align=left;verticalAlign=top;"
            "spacingLeft=10;spacingTop=8;spacingRight=10;fontFamily=monospace;"
            "fillColor=#ffffff;strokeColor=#a78bfa;fontColor=#4c1d95;fontSize=11;"
        ),
        vertex=True,
        geometry={"x": ox + 1515, "y": 510, "width": 285, "height": 140},
    )

    # --- Store 2: Machine-Local Store ---
    _add_proposed_class(
        root,
        cell_id="p_cls_ProjectWorkspace",
        name="ProjectWorkspace",
        stereotype="1:1 with Folder(role=project)",
        id_pattern="ws:<folder_id>",
        fields=[
            ("repo_path", "str | None", ""),
            ("worktrees_base_dir", "str | None", ""),
            ("created_at", "str", ""),
        ],
        x=ox + 25,
        y=945,
        w=275,
        fill="#fef3c7",
        stroke="#d97706",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_WorktreeSlot",
        name="WorktreeSlot",
        stereotype="parent = ProjectWorkspace",
        id_pattern="wt:<project_id>:primary|...",
        fields=[
            ("is_primary", "bool", ""),
            ("worktree_path", "str | None", ""),
            ("branch", "str | None", ""),
            ("active_issue_id", "str | None", "note:lock -> TaskItem"),
            ("external_lock_owner", "str | None", ""),
            ("external_lock_source", "str | None", ""),
            ("locked_at", "str | None", ""),
            ("rank", "float", ""),
        ],
        x=ox + 335,
        y=945,
        w=305,
        fill="#fde68a",
        stroke="#b45309",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_IssueWorktreeBinding",
        name="IssueWorktreeBinding",
        stereotype="parent = WorktreeSlot",
        id_pattern="iwb:<issue_id>",
        fields=[
            ("issue_id", "str", "note:-> TaskItem"),
            ("created_at", "str", ""),
        ],
        x=ox + 685,
        y=945,
        w=230,
        fill="#fef3c7",
        stroke="#d97706",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_QueuedAction",
        name="QueuedAction",
        stereotype="parent = WorktreeSlot (FIFO)",
        fields=[
            ("issue_id", "str", "note:-> TaskItem"),
            ("action_kind", "str", ""),
            ("agent_id", "str | None", "note:-> AgentPlacement"),
            ("rank", "float", ""),
            ("queued_at", "str", ""),
        ],
        x=ox + 685,
        y=1100,
        w=230,
        fill="#fef3c7",
        stroke="#d97706",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_UserSettings",
        name="UserSettings",
        stereotype="local ConfigStore singleton",
        id_pattern="user-settings",
        fields=[
            ("thread_open_target", "Literal", ""),
            ("theme_preference", "Literal", ""),
            ("default_t3_project_id", "str | None", ""),
        ],
        x=ox + 945,
        y=945,
        w=210,
        fill="#fef3c7",
        stroke="#d97706",
    )

    # --- Store 3: Ephemeral Live Telemetry ---
    _add_proposed_class(
        root,
        cell_id="p_cls_AgentRuntime",
        name="T3ThreadRuntime",
        stereotype="ephemeral · 1:1 with AgentPlacement",
        id_pattern="<t3_thread_id>",
        fields=[
            ("display_state", "str", "note:running|waiting|settled|..."),
            ("raw_status", "str", ""),
            ("is_running", "bool", ""),
            ("active_in_t3", "bool", ""),
            ("settled", "bool", ""),
            ("unread", "bool", ""),
            ("archived", "bool", ""),
            ("pinned", "bool", ""),
            ("is_subagent", "bool", ""),
            ("worktree_path", "str | None", ""),
            ("branch", "str | None", ""),
            ("context_used_tokens", "int | None", ""),
            ("context_max_tokens", "int | None", ""),
            ("pending_request", "dict | None", ""),
            ("updated_at", "str", ""),
        ],
        x=ox + 1225,
        y=945,
        w=315,
        fill="#bae6fd",
        stroke="#0284c7",
    )
    _add_proposed_class(
        root,
        cell_id="p_cls_GitSlotStatus",
        name="WorktreeGitStatus",
        stereotype="ephemeral · 1:1 with WorktreeSlot",
        id_pattern="<worktree_slot_id>",
        fields=[
            ("ahead_count", "int", "new:live git"),
            ("behind_count", "int", "new:live git"),
            ("upstream", "str | None", "new:live git"),
        ],
        x=ox + 1565,
        y=945,
        w=260,
        fill="#bae6fd",
        stroke="#0284c7",
    )
    _add_cell(
        root,
        cell_id="p_note_ephemeral",
        value=(
            "<b>Why separate Ephemeral Store?</b><br/>"
            "• Token ticks, git ahead/behind &amp; running<br/>"
            "  flags no longer dirty SQLite WAL<br/>"
            "• Cleaner deltas, smaller DB snapshots,<br/>"
            "  zero accidental undo entries<br/>"
            "• UI merges <code>AgentPlacement</code> +<br/>"
            "  <code>T3ThreadRuntime</code> in Projector"
        ),
        style=(
            "shape=note;whiteSpace=wrap;html=1;backgroundOutline=1;size=14;"
            "align=left;verticalAlign=top;spacingLeft=8;spacingTop=6;spacingRight=8;"
            "fillColor=#e0f2fe;strokeColor=#0284c7;fontColor=#0c4a6e;fontSize=11;"
        ),
        vertex=True,
        geometry={"x": ox + 1565, "y": 1105, "width": 260, "height": 155},
    )

    # --- Proposed Edges ---
    p_edges = [
        # Inheritance
        EdgeSpec("p_e_tn_ent", "p_cls_TreeNode", "p_cls_Entity", "extends", "extends", exit_x=0, exit_y=0.35, entry_x=1, entry_y=0.5),
        EdgeSpec("p_e_tr_tn", "p_cls_TriageNode", "p_cls_TreeNode", "extends", "extends", exit_x=0, exit_y=0.35, entry_x=1, entry_y=0.45),
        EdgeSpec("p_e_folder_tr", "p_cls_Folder", "p_cls_TriageNode", "extends", "extends", exit_x=0.5, exit_y=0, entry_x=0.25, entry_y=1),
        EdgeSpec("p_e_task_tr", "p_cls_TaskItem", "p_cls_TriageNode", "extends", "extends", exit_x=0.5, exit_y=0, entry_x=0.55, entry_y=1),
        EdgeSpec("p_e_note_tn", "p_cls_Note", "p_cls_TreeNode", "extends", "extends", exit_x=0.5, exit_y=0, entry_x=0.8, entry_y=1, waypoints=((ox + 947, 405), (ox + 500, 405))),
        # Board placement (clean FK!)
        EdgeSpec("p_e_triage_board", "p_cls_TriageNode", "p_cls_BoardColumn", "board.column_id (0..1)", "ok", exit_x=1, exit_y=0.55, entry_x=0, entry_y=0.5),
        # Containment inside Store 1
        EdgeSpec("p_e_task_folder", "p_cls_TaskItem", "p_cls_Folder", "parent_id", "parent", exit_x=0, exit_y=0.4, entry_x=1, entry_y=0.4),
        EdgeSpec("p_e_comment_node", "p_cls_Comment", "p_cls_TaskItem", "parent_id\n(TreeNode)", "parent", exit_x=0, exit_y=0.4, entry_x=1, entry_y=0.85),
        EdgeSpec("p_e_agent_target", "p_cls_AgentPlacement", "p_cls_TaskItem", "parent_id (0..1 Issue | 0..N Folder)", "parent", exit_x=0.5, exit_y=1, entry_x=0.5, entry_y=1, waypoints=((ox + 1287, 665), (ox + 600, 665))),
        # Cross-store links (Store 2 -> Store 1, Store 3 -> Store 1/2)
        EdgeSpec("p_e_ws_folder", "p_cls_ProjectWorkspace", "p_cls_Folder", "parent_id", "ref", exit_x=0.3, exit_y=0, entry_x=0.2, entry_y=1),
        EdgeSpec("p_e_slot_ws", "p_cls_WorktreeSlot", "p_cls_ProjectWorkspace", "parent_id", "parent", exit_x=0, exit_y=0.3, entry_x=1, entry_y=0.5),
        EdgeSpec("p_e_slot_issue", "p_cls_WorktreeSlot", "p_cls_TaskItem", "active_issue_id", "ref", exit_x=0.5, exit_y=0, entry_x=0.35, entry_y=1, waypoints=((ox + 487, 875), (ox + 550, 875))),
        EdgeSpec("p_e_iwb_slot", "p_cls_IssueWorktreeBinding", "p_cls_WorktreeSlot", "parent_id", "parent", exit_x=0, exit_y=0.5, entry_x=1, entry_y=0.2),
        EdgeSpec("p_e_qa_slot", "p_cls_QueuedAction", "p_cls_WorktreeSlot", "parent_id", "parent", exit_x=0, exit_y=0.5, entry_x=1, entry_y=0.75),
        EdgeSpec("p_e_rt_agent", "p_cls_AgentRuntime", "p_cls_AgentPlacement", "1:1 by thread_id", "ref", exit_x=0.5, exit_y=0, entry_x=0.7, entry_y=1),
        EdgeSpec("p_e_git_slot", "p_cls_GitSlotStatus", "p_cls_WorktreeSlot", "1:1 by slot_id", "ref", exit_x=0.5, exit_y=1, entry_x=0.5, entry_y=1, waypoints=((ox + 1695, 1320), (ox + 487, 1320))),
    ]

    p_styles = {
        "extends": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "endArrow=block;endFill=0;endSize=10;strokeColor=#475569;strokeWidth=1.5;"
            "fontColor=#475569;fontSize=10;labelBackgroundColor=#ffffff;"
        ),
        "parent": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "endArrow=open;endFill=0;strokeColor=#2563eb;strokeWidth=1.5;"
            "fontColor=#1d4ed8;fontSize=10;labelBackgroundColor=#ffffff;"
        ),
        "ref": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "dashed=1;dashPattern=6 4;endArrow=open;endFill=0;strokeColor=#7c3aed;strokeWidth=1.5;"
            "fontColor=#6d28d9;fontSize=10;labelBackgroundColor=#ffffff;"
        ),
        "ok": (
            "edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;"
            "endArrow=classic;endFill=1;strokeColor=#16a34a;strokeWidth=2.5;"
            "fontColor=#15803d;fontStyle=1;fontSize=11;labelBackgroundColor=#f0fdf4;"
        ),
    }

    for edge in p_edges:
        parts = [p_styles[edge.kind]]
        if edge.exit_x is not None:
            parts.append(f"exitX={edge.exit_x};exitY={edge.exit_y};exitDx=0;exitDy=0;")
        if edge.entry_x is not None:
            parts.append(f"entryX={edge.entry_x};entryY={edge.entry_y};entryDx=0;entryDy=0;")
        _add_cell(
            root,
            cell_id=edge.id,
            value=html.escape(edge.label),
            style="".join(parts),
            edge=True,
            source=edge.source,
            target=edge.target,
            geometry={"relative": "1"},
            waypoints=edge.waypoints,
        )


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate TriageTree domain model .drawio diagram.")
    parser.add_argument(
        "--out",
        type=Path,
        default=REPO_ROOT / "docs" / "domain-model.drawio",
        help="Output .drawio file path (default: docs/domain-model.drawio)",
    )
    args = parser.parse_args()
    xml_text = build_diagram_xml()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(xml_text, encoding="utf-8")
    print(f"Wrote {args.out} ({len(xml_text)} bytes)")


if __name__ == "__main__":
    main()
