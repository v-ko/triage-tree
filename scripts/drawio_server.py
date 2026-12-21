#!/usr/bin/env python3
"""Minimal live-reloading .drawio viewer & editor server (stdlib only).

Features:
- View mode: crisp draw.io SVG rendering (viewer.diagrams.net) with smooth
  left-drag pan, wheel zoom toward cursor, Fit / 100% / +/- controls, and
  automatic live-reload via SSE while preserving pan & zoom.
- Edit mode: embeds draw.io (embed.diagrams.net) so you can move/edit shapes
  and hit Save (Ctrl+S) to write straight back to the local .drawio file.

Usage:
    python3 scripts/drawio_server.py docs/domain-model.drawio --port 8787
"""

from __future__ import annotations

import argparse
import json
import os
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

DEFAULT_FILE = Path(__file__).resolve().parent.parent / "docs" / "domain-model.drawio"

INDEX_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>__TITLE__ — draw.io live viewer</title>
<script src="https://viewer.diagrams.net/js/viewer-static.min.js"></script>
<style>
  :root {
    --bg: #f1f5f9;
    --bar: #0f172a;
    --bar-fg: #e2e8f0;
    --btn: #1e293b;
    --btn-hover: #334155;
    --accent: #3b82f6;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); }
  body { display: flex; flex-direction: column; }
  header {
    height: 40px; padding: 0 12px; display: flex; align-items: center; gap: 8px;
    background: var(--bar); color: var(--bar-fg); font-size: 13px; flex-shrink: 0;
    user-select: none; border-bottom: 1px solid #334155;
  }
  .file-name { font-family: ui-monospace, monospace; font-size: 12px; color: #94a3b8; margin-right: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .spacer { flex: 1; }
  button {
    background: var(--btn); color: var(--bar-fg); border: 1px solid #334155;
    border-radius: 5px; padding: 4px 10px; font-size: 12px; cursor: pointer;
  }
  button:hover { background: var(--btn-hover); }
  button.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.warn { background: #b45309; border-color: #d97706; color: #fff; }
  .status { font-size: 11px; color: #94a3b8; min-width: 90px; text-align: right; }
  .status.ok { color: #4ade80; }
  .zoom-label { font-family: ui-monospace, monospace; font-size: 12px; min-width: 46px; text-align: center; color: #cbd5e1; }
  #stage {
    position: relative; flex: 1; overflow: hidden; cursor: grab;
    background: radial-gradient(circle, #cbd5e1 1px, transparent 1px) 0 0 / 20px 20px, #f8fafc;
  }
  #stage.panning { cursor: grabbing; }
  #canvas-wrap {
    position: absolute; top: 0; left: 0; transform-origin: 0 0;
    padding: 24px; min-width: 5000px;
  }
  #canvas-wrap .geDiagramContainer { background: transparent !important; border: none !important; overflow: visible !important; }
  #editor-frame { flex: 1; width: 100%; border: none; display: none; }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <header>
    <span class="file-name" title="__FILEPATH__">__TITLE__</span>
    <button id="btn-view" class="active" title="Read-only pan & zoom (auto-reloads on edit)">View</button>
    <button id="btn-edit" title="Open in draw.io editor (Ctrl+S saves to disk)">Edit in draw.io</button>
    <span id="view-controls" style="display:flex;align-items:center;gap:6px;margin-left:8px;">
      <button id="btn-zoom-out" title="Zoom out">−</button>
      <span id="zoom-label" class="zoom-label">100%</span>
      <button id="btn-zoom-in" title="Zoom in">+</button>
      <button id="btn-fit" title="Fit diagram to window (shortcut: 0)">Fit</button>
      <button id="btn-reset" title="Reset to 100% (shortcut: 1)">100%</button>
    </span>
    <span class="spacer"></span>
    <button id="btn-disk-reload" class="warn hidden" title="File changed on disk; click to load latest">Disk changed — Reload</button>
    <span id="status" class="status">Loading…</span>
  </header>

  <div id="stage">
    <div id="canvas-wrap"><div id="diagram-host"></div></div>
  </div>
  <iframe id="editor-frame" allow="clipboard-read; clipboard-write"></iframe>

<script>
(() => {
  const stage = document.getElementById("stage");
  const wrap = document.getElementById("canvas-wrap");
  const host = document.getElementById("diagram-host");
  const frame = document.getElementById("editor-frame");
  const statusEl = document.getElementById("status");
  const zoomLabel = document.getElementById("zoom-label");
  const viewControls = document.getElementById("view-controls");
  const btnView = document.getElementById("btn-view");
  const btnEdit = document.getElementById("btn-edit");
  const btnDiskReload = document.getElementById("btn-disk-reload");

  let mode = "view"; // "view" | "edit"
  let currentXml = "";
  let currentMtime = 0;
  let editorReady = false;
  let editorDirty = false;
  let hasFittedOnce = false;

  // Pan & zoom transform state for View mode
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOrigTx = 0;
  let dragOrigTy = 0;

  function setStatus(text, ok = false) {
    statusEl.textContent = text;
    statusEl.className = ok ? "status ok" : "status";
  }

  function applyTransform() {
    wrap.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  }

  function fitToViewport() {
    const svg = host.querySelector("svg");
    if (!svg) return;
    const sr = stage.getBoundingClientRect();
    const bw = svg.viewBox?.baseVal?.width || svg.getBoundingClientRect().width / scale || 1600;
    const bh = svg.viewBox?.baseVal?.height || svg.getBoundingClientRect().height / scale || 1000;
    if (bw <= 0 || bh <= 0 || sr.width <= 0 || sr.height <= 0) return;
    const pad = 48;
    scale = Math.min((sr.width - pad) / bw, (sr.height - pad) / bh, 1.2);
    scale = Math.max(0.15, Math.min(scale, 4));
    tx = (sr.width - bw * scale) / 2 - 24 * scale;
    ty = (sr.height - bh * scale) / 2 - 24 * scale;
    applyTransform();
  }

  function zoomAt(factor, clientX, clientY) {
    const rect = stage.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    const next = Math.max(0.1, Math.min(6, scale * factor));
    const ratio = next / scale;
    tx = cx - (cx - tx) * ratio;
    ty = cy - (cy - ty) * ratio;
    scale = next;
    applyTransform();
  }

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOrigTx = tx;
    dragOrigTy = ty;
    stage.classList.add("panning");
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    tx = dragOrigTx + (e.clientX - dragStartX);
    ty = dragOrigTy + (e.clientY - dragStartY);
    applyTransform();
  });
  const endDrag = () => { dragging = false; stage.classList.remove("panning"); };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(factor, e.clientX, e.clientY);
  }, { passive: false });
  stage.addEventListener("dblclick", () => fitToViewport());

  document.getElementById("btn-zoom-in").onclick = () => {
    const r = stage.getBoundingClientRect();
    zoomAt(1.25, r.left + r.width / 2, r.top + r.height / 2);
  };
  document.getElementById("btn-zoom-out").onclick = () => {
    const r = stage.getBoundingClientRect();
    zoomAt(1 / 1.25, r.left + r.width / 2, r.top + r.height / 2);
  };
  document.getElementById("btn-fit").onclick = () => fitToViewport();
  document.getElementById("btn-reset").onclick = () => { scale = 1; tx = 12; ty = 12; applyTransform(); };

  window.addEventListener("keydown", (e) => {
    if (mode !== "view") return;
    if (e.key === "0") fitToViewport();
    else if (e.key === "1") { scale = 1; tx = 12; ty = 12; applyTransform(); }
    else if (e.key === "+" || e.key === "=") document.getElementById("btn-zoom-in").click();
    else if (e.key === "-") document.getElementById("btn-zoom-out").click();
  });

  function renderView(xml) {
    host.innerHTML = "";
    const box = document.createElement("div");
    host.appendChild(box);
    if (!window.GraphViewer || !window.mxUtils) {
      setStatus("draw.io viewer failed to load");
      return;
    }
    const doc = window.mxUtils.parseXml(xml);
    new window.GraphViewer(box, doc.documentElement, {
      highlight: "#3b82f6",
      nav: false,
      resize: false,
      lightbox: false,
      border: 12,
    });
    if (!hasFittedOnce) {
      hasFittedOnce = true;
      requestAnimationFrame(() => fitToViewport());
    }
  }

  async function fetchDiagram(force = false) {
    const res = await fetch("/api/diagram", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mtime = Number(res.headers.get("X-Diagram-Mtime") || "0");
    const xml = await res.text();
    if (!force && mtime === currentMtime && xml === currentXml) return;
    currentMtime = mtime;
    currentXml = xml;
    btnDiskReload.classList.add("hidden");
    if (mode === "view") {
      renderView(xml);
      setStatus("Live", true);
    } else if (editorReady) {
      if (editorDirty && !force) {
        btnDiskReload.classList.remove("hidden");
        setStatus("Disk changed");
      } else {
        editorDirty = false;
        frame.contentWindow.postMessage(JSON.stringify({ action: "load", xml, autosave: 0 }), "*");
        setStatus("Synced", true);
      }
    }
  }

  function switchMode(next) {
    if (mode === next) return;
    mode = next;
    btnView.classList.toggle("active", mode === "view");
    btnEdit.classList.toggle("active", mode === "edit");
    viewControls.classList.toggle("hidden", mode !== "view");
    stage.style.display = mode === "view" ? "block" : "none";
    frame.style.display = mode === "edit" ? "block" : "none";

    if (mode === "view") {
      renderView(currentXml);
      setStatus("Live", true);
    } else {
      editorReady = false;
      editorDirty = false;
      setStatus("Opening draw.io…");
      frame.src = "https://embed.diagrams.net/?embed=1&proto=json&spin=1&ui=min&noExitBtn=1&saveAndExit=0&libraries=1";
    }
  }

  btnView.onclick = () => switchMode("view");
  btnEdit.onclick = () => switchMode("edit");
  btnDiskReload.onclick = () => fetchDiagram(true);

  window.addEventListener("message", async (evt) => {
    if (evt.source !== frame.contentWindow || typeof evt.data !== "string") return;
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    if (msg.event === "init") {
      editorReady = true;
      frame.contentWindow.postMessage(JSON.stringify({ action: "load", xml: currentXml, autosave: 0 }), "*");
      setStatus("Editor ready", true);
    } else if (msg.event === "change" || msg.event === "autosave") {
      editorDirty = true;
      setStatus("Unsaved edits");
    } else if (msg.event === "save") {
      setStatus("Saving…");
      const res = await fetch("/api/diagram", {
        method: "PUT",
        headers: { "Content-Type": "application/xml; charset=utf-8" },
        body: msg.xml,
      });
      if (res.ok) {
        currentXml = msg.xml;
        currentMtime = Number(res.headers.get("X-Diagram-Mtime") || Date.now());
        editorDirty = false;
        btnDiskReload.classList.add("hidden");
        frame.contentWindow.postMessage(JSON.stringify({ action: "status", message: "Saved to disk", modified: false }), "*");
        setStatus("Saved", true);
      } else {
        setStatus("Save failed");
      }
    }
  });

  // Live reload via SSE
  function connectEvents() {
    const es = new EventSource("/api/events");
    es.addEventListener("changed", () => fetchDiagram(false).catch(() => {}));
    es.onerror = () => {
      setStatus("Reconnecting…");
      es.close();
      setTimeout(connectEvents, 1500);
    };
  }

  fetchDiagram(true).then(() => connectEvents()).catch((err) => setStatus(`Error: ${err.message}`));
})();
</script>
</body>
</html>
"""


def make_handler(diagram_path: Path) -> type[BaseHTTPRequestHandler]:
    class DrawioHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: object) -> None:
            return

        def _mtime_ns(self) -> int:
            try:
                return diagram_path.stat().st_mtime_ns
            except FileNotFoundError:
                return 0

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path in ("/", "/index.html"):
                body = (
                    INDEX_HTML.replace("__TITLE__", diagram_path.name)
                    .replace("__FILEPATH__", str(diagram_path))
                    .encode("utf-8")
                )
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if parsed.path == "/api/diagram":
                if not diagram_path.exists():
                    self.send_error(HTTPStatus.NOT_FOUND, f"Not found: {diagram_path}")
                    return
                raw = diagram_path.read_bytes()
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/xml; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Diagram-Mtime", str(self._mtime_ns()))
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            if parsed.path == "/api/events":
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                last_mtime = self._mtime_ns()
                last_ping = time.monotonic()
                try:
                    self.wfile.write(b": connected\n\n")
                    self.wfile.flush()
                    while True:
                        time.sleep(0.35)
                        cur = self._mtime_ns()
                        if cur != last_mtime:
                            last_mtime = cur
                            payload = json.dumps({"mtime": cur}).encode("utf-8")
                            self.wfile.write(b"event: changed\ndata: " + payload + b"\n\n")
                            self.wfile.flush()
                        elif time.monotonic() - last_ping > 15:
                            last_ping = time.monotonic()
                            self.wfile.write(b": ping\n\n")
                            self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return

            self.send_error(HTTPStatus.NOT_FOUND)

        def do_PUT(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/api/diagram":
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            length = int(self.headers.get("Content-Length") or "0")
            data = self.rfile.read(length)
            if not data.strip().startswith((b"<mxfile", b"<?xml", b"<mxGraphModel")):
                self.send_error(HTTPStatus.BAD_REQUEST, "Expected draw.io XML payload")
                return
            tmp = diagram_path.with_suffix(diagram_path.suffix + ".tmp")
            tmp.write_bytes(data)
            os.replace(tmp, diagram_path)
            self.send_response(HTTPStatus.OK)
            self.send_header("X-Diagram-Mtime", str(self._mtime_ns()))
            self.send_header("Content-Length", "0")
            self.end_headers()

    return DrawioHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Minimal live-reloading .drawio viewer/editor server.")
    parser.add_argument(
        "file",
        nargs="?",
        type=Path,
        default=DEFAULT_FILE,
        help=f"Path to .drawio file (default: {DEFAULT_FILE})",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8787, help="Bind port (default: 8787)")
    args = parser.parse_args()

    target = args.file.resolve()
    if not target.exists():
        raise SystemExit(f"Diagram file does not exist: {target}")

    server = ThreadingHTTPServer((args.host, args.port), make_handler(target))
    print(f"Serving {target} at http://{args.host}:{args.port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
