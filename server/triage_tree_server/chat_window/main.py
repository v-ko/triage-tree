"""Entry point for the TriageTree standalone desktop Chat window.

Follows SivKit + Pamet desktop_app conventions:
- Fast single-instance handoff before importing Qt/WebEngine.
- `QT_QUICK_BACKEND=software` workaround (PYSIDE-3323) before WebEngine init.
- `QtWebEngineQuick.initialize()` before `QApplication`.
- `sivkit.set_main_loop(QtMainLoop(app))` with `@action`-only state mutations.
- Clean `del engine` teardown after `app.exec()`.
"""

from __future__ import annotations

import argparse
import logging
import os
import signal
import sys
import time
from pathlib import Path

from triage_tree_server.chat_window.control_server import ChatWindowControlServer
from triage_tree_server.chat_window.instance_check import (
    InstanceLock,
    instance_lock_path_for_data_dir,
    lock_path_for_data_dir,
    probe_running_instance,
    release_lock_file,
    send_open_thread,
    write_lock_file,
)
from triage_tree_server.chat_window.launcher import resolve_frontend_url

DEFAULT_SERVER_URL = "http://127.0.0.1:4180"
APP_ICON_PATH = Path(__file__).resolve().parent / "triage-tree-icon.svg"
log = logging.getLogger(__name__)


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="triage-tree-chat",
        description="Standalone SivKit desktop Chat window for TriageTree",
    )
    parser.add_argument(
        "positional_thread_id",
        nargs="?",
        default=None,
        help="Optional T3 thread ID to open",
    )
    parser.add_argument(
        "--thread-id",
        default=None,
        help="T3 thread ID to open (overrides positional argument)",
    )
    parser.add_argument(
        "--server-url",
        default=os.environ.get("TRIAGE_TREE_SERVER_URL", DEFAULT_SERVER_URL),
        help=f"TriageTree backend server URL (default: {DEFAULT_SERVER_URL})",
    )
    parser.add_argument(
        "--frontend-url",
        default=None,
        help="Optional frontend URL (e.g. http://127.0.0.1:5174 for Vite dev server)",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=Path(
            os.environ.get("TRIAGE_TREE_DATA_DIR", str(Path.home() / "triage_tree_data"))
        ),
        help="TriageTree data directory for single-instance lock file",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    args = _parse_args(argv)
    raw_tid = args.thread_id if args.thread_id is not None else args.positional_thread_id
    thread_id = raw_tid.strip() if isinstance(raw_tid, str) and raw_tid.strip() else None

    server_url = str(args.server_url).rstrip("/")
    frontend_url = resolve_frontend_url(server_url, args.frontend_url)
    data_dir: Path = args.data_dir
    lock_path = lock_path_for_data_dir(data_dir)

    # Fast single-instance handoff before loading PySide6 / Chromium WebEngine
    existing = probe_running_instance(lock_path)
    if existing is not None:
        try:
            send_open_thread(existing, thread_id)
            log.info("Handed off thread %r to running chat window (pid %d)", thread_id, existing.pid)
            return 0
        except Exception:
            log.warning("Existing chat window did not respond; checking startup lock")

    # Reserve single-instance ownership across the entire Qt/QML startup & lifetime
    instance_lock = InstanceLock(instance_lock_path_for_data_dir(data_dir))
    if not instance_lock.try_acquire():
        deadline = time.monotonic() + 15.0
        acquired = False
        while time.monotonic() < deadline:
            existing = probe_running_instance(lock_path, timeout=0.25, cleanup_stale=False)
            if existing is not None:
                try:
                    send_open_thread(existing, thread_id)
                    log.info(
                        "Handed off thread %r to running chat window (pid %d)",
                        thread_id,
                        existing.pid,
                    )
                    return 0
                except Exception:
                    pass
            if instance_lock.try_acquire():
                acquired = True
                break
            time.sleep(0.05)
        if not acquired:
            log.error("Another chat window instance holds the startup lock but did not become ready")
            return 1

    try:
        # PYSIDE-3323: software QQuick backend prevents black/stale WebEngineView after minimize-restore
        os.environ.setdefault("QT_QUICK_BACKEND", "software")

        try:
            from PySide6.QtCore import QSettings, QTimer, QUrl
            from PySide6.QtGui import QIcon, QWindow
            from PySide6.QtQml import QQmlApplicationEngine
            from PySide6.QtQuickControls2 import QQuickStyle
            from PySide6.QtWebEngineQuick import QtWebEngineQuick
            from PySide6.QtWidgets import QApplication
        except ImportError as exc:
            print(
                "PySide6 with QtWebEngine is required for triage-tree-chat.\n"
                "Install it with: pip install 'triage-tree-server[desktop]'\n"
                f"Import error: {exc}",
                file=sys.stderr,
            )
            return 1

        import sivkit
        from sivkit.platform.qt_widgets.qt_main_loop import QtMainLoop

        from triage_tree_server.chat_window.actions import open_thread, set_zoom_factor
        from triage_tree_server.chat_window.qml_backend import (
            QmlChatBackend,
            load_saved_zoom_factor,
        )
        from triage_tree_server.chat_window.view_state import ChatWindowViewState

        QtWebEngineQuick.initialize()

        app = QApplication([sys.argv[0]])
        app.setApplicationName("TriageTree Chat")
        app.setOrganizationName("TriageTree")
        app.setDesktopFileName("triage-tree-chat")
        if APP_ICON_PATH.is_file():
            app.setWindowIcon(QIcon(str(APP_ICON_PATH)))
        QQuickStyle.setStyle("Fusion")

        main_loop = QtMainLoop(app)
        sivkit.set_main_loop(main_loop)

        settings = QSettings()
        state = ChatWindowViewState()
        # Seed initial state via @action before wiring persistence and loading QML
        set_zoom_factor(state, load_saved_zoom_factor(settings), show_feedback=False)
        open_thread(state, frontend_url, thread_id, raise_window=False)

        backend = QmlChatBackend(
            state,
            server_url=server_url,
            frontend_url=frontend_url,
            settings=settings,
        )

        engine = QQmlApplicationEngine()
        engine.rootContext().setContextProperty("chatState", state)
        engine.rootContext().setContextProperty("backend", backend)

        qml_path = Path(__file__).resolve().parent / "ChatWindow.qml"
        engine.load(QUrl.fromLocalFile(str(qml_path)))

        if not engine.rootObjects():
            log.error("Failed to load QML file: %s", qml_path)
            del engine
            return 1

        root_window = engine.rootObjects()[0]
        if isinstance(root_window, QWindow):
            backend.install_zoom_event_filter(root_window)
            backend.attach_window_geometry(root_window)
            app.aboutToQuit.connect(backend.save_window_geometry)

        control_server = ChatWindowControlServer(
            on_open_thread=lambda tid: open_thread(state, frontend_url, tid, raise_window=True),
            get_thread_id=lambda: state.threadId or None,
            on_quit=app.quit,
            dispatch=lambda fn, call_args: main_loop.call_delayed(fn, 0, call_args),
        )
        port = control_server.start()
        write_lock_file(lock_path, port=port, token=control_server.token)

        # Allow Ctrl+C in terminal to quit cleanly
        signal.signal(signal.SIGINT, lambda *_: app.quit())
        sigint_timer = QTimer()
        sigint_timer.setInterval(250)
        sigint_timer.timeout.connect(lambda: None)
        sigint_timer.start()

        try:
            return int(app.exec())
        finally:
            sigint_timer.stop()
            backend.save_window_geometry()
            # Destroy QML engine before Python objects/control server so QML handlers don't outlive backend
            del engine
            control_server.stop()
            release_lock_file(lock_path)
    finally:
        instance_lock.release()


if __name__ == "__main__":
    raise SystemExit(main())
