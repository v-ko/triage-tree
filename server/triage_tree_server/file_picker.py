"""One-shot PySide6 native file picker subprocess for attaching local docs."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

_DEFAULT_TITLE = "Attach plan or review document"
_DEFAULT_FILTER = "Markdown & Review Docs (*.md *.markdown);;All Files (*)"


def _run_qt_dialog(start_dir: str, title: str, file_filter: str) -> str | None:
    try:
        from PySide6.QtWidgets import QApplication, QFileDialog
    except ModuleNotFoundError as err:
        raise RuntimeError(
            "Native file picker requires PySide6 (install with `pip install triage-tree-server[desktop]`)"
        ) from err

    app = QApplication.instance() or QApplication([])
    selected, _ = QFileDialog.getOpenFileName(None, title, start_dir, file_filter)
    app.quit()
    return selected or None


async def pick_local_file(
    start_dir: Path | None = None,
    *,
    title: str = _DEFAULT_TITLE,
    file_filter: str = _DEFAULT_FILTER,
    timeout: float = 300.0,
) -> str | None:
    """Launch a short-lived PySide6 QFileDialog subprocess without blocking uvicorn."""
    resolved_start = str(start_dir) if start_dir and start_dir.is_dir() else str(Path.home())
    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "triage_tree_server.file_picker",
        "--start-dir",
        resolved_start,
        "--title",
        title,
        "--filter",
        file_filter,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError as err:
        proc.kill()
        await proc.wait()
        raise TimeoutError("File picker timed out") from err
    except asyncio.CancelledError:
        proc.kill()
        await proc.wait()
        raise

    if proc.returncode != 0:
        err_msg = stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(err_msg or f"Qt file picker exited with status {proc.returncode}")

    lines = [line.strip() for line in stdout.decode("utf-8", errors="replace").splitlines() if line.strip()]
    if not lines:
        return None
    payload = json.loads(lines[-1])
    chosen = payload.get("path") if isinstance(payload, dict) else None
    return chosen if isinstance(chosen, str) and chosen else None


def main() -> None:
    parser = argparse.ArgumentParser(description="Open a native Qt file picker and print JSON")
    parser.add_argument("--start-dir", default=str(Path.home()))
    parser.add_argument("--title", default=_DEFAULT_TITLE)
    parser.add_argument("--filter", default=_DEFAULT_FILTER)
    args = parser.parse_args()

    chosen = _run_qt_dialog(args.start_dir, args.title, args.filter)
    sys.stdout.write(json.dumps({"path": chosen}, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
