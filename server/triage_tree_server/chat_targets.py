"""Swappable chat-target state adapters and reactive coordinator for active-agent tracking.

Decouples Triage Tree's active-agent highlight from any single chat UI:
  - `T3ChatStateAdapter` observes T3 Code's active thread via `T3BridgeService`.
  - `ViiChatStateAdapter` observes Vii's selected desktop session via `/ws/chat-state`.
  - `ActiveChatCoordinator` watches `UserSettings.thread_open_target` in `config_store`,
    hot-swaps the mounted adapter on change, and projects `ActiveChatSnapshot` into the
    transient `ActiveChatState` singleton in the SivKit store.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

from sivkit.storage.delta import Delta
from sivkit.storage.origin import Origin

from triage_tree_server.actions.agents import set_active_chat_state
from triage_tree_server.model import USER_SETTINGS_ID
from triage_tree_server.vii_client import read_vii_desktop_token, resolve_vii_server_url

if TYPE_CHECKING:
    from triage_tree_server.storage_service import StorageService
    from triage_tree_server.t3_bridge import T3BridgeService

log = logging.getLogger(__name__)

try:
    import websockets
    from websockets.typing import Subprotocol

    WEBSOCKETS_AVAILABLE = True
except ImportError:  # pragma: no cover
    websockets = None  # type: ignore[assignment]
    Subprotocol = None  # type: ignore[assignment]
    WEBSOCKETS_AVAILABLE = False


@dataclass(frozen=True)
class ActiveChatSnapshot:
    target: str
    thread_id: str | None = None
    connected: bool = False


class ChatStateAdapter(Protocol):
    target_id: str

    def snapshot(self) -> ActiveChatSnapshot: ...

    async def start(self, on_change: Callable[[ActiveChatSnapshot], None]) -> None: ...

    async def stop(self) -> None: ...

    def notify_opened(self, thread_id: str) -> None: ...


def extract_vii_thread_id(session_id: Any) -> str | None:
    """Convert a Vii session ID (`t3:<thread_id>`) to a TriageTree thread ID, or None."""
    if not isinstance(session_id, str):
        return None
    cleaned = session_id.strip()
    if not cleaned.startswith("t3:"):
        return None
    tid = cleaned[3:].strip()
    return tid or None


def _http_to_ws_url(base_url: str, path: str) -> str:
    clean = base_url.rstrip("/")
    if clean.startswith("https://"):
        ws_base = "wss://" + clean[len("https://") :]
    elif clean.startswith("http://"):
        ws_base = "ws://" + clean[len("http://") :]
    else:
        ws_base = clean
    return f"{ws_base}{path}"


class T3ChatStateAdapter:
    """Active-chat state adapter backed by T3 Code's `T3BridgeService`."""

    target_id = "t3"

    def __init__(self, t3_bridge: T3BridgeService | None) -> None:
        self._bridge = t3_bridge
        self._on_change: Callable[[ActiveChatSnapshot], None] | None = None

    def snapshot(self) -> ActiveChatSnapshot:
        if self._bridge is None or not self._bridge.connected:
            return ActiveChatSnapshot(target=self.target_id, thread_id=None, connected=False)
        return ActiveChatSnapshot(
            target=self.target_id,
            thread_id=self._bridge.active_thread_id,
            connected=True,
        )

    def _emit(self) -> None:
        cb = self._on_change
        if cb is not None:
            cb(self.snapshot())

    def _on_connected(self, _connected: bool) -> None:
        self._emit()

    def _on_active_thread(self, _thread_id: str | None) -> None:
        self._emit()

    async def start(self, on_change: Callable[[ActiveChatSnapshot], None]) -> None:
        self._on_change = on_change
        if self._bridge is not None:
            self._bridge.add_connected_callback(self._on_connected)
            self._bridge.add_active_thread_callback(self._on_active_thread)
        self._emit()

    async def stop(self) -> None:
        if self._bridge is not None:
            self._bridge.remove_connected_callback(self._on_connected)
            self._bridge.remove_active_thread_callback(self._on_active_thread)
        self._on_change = None

    def notify_opened(self, thread_id: str) -> None:
        if self._bridge is not None:
            self._bridge.set_active_thread(thread_id)
            self._emit()


class ViiChatStateAdapter:
    """Active-chat state adapter subscribed to Vii's read-only `/ws/chat-state` stream."""

    target_id = "vii"

    def __init__(
        self,
        *,
        server_url: str | None = None,
        token_file: Path | None = None,
        retry_delay: float = 1.0,
        max_retry_delay: float = 3.0,
    ) -> None:
        self._server_url = server_url
        self._token_file = token_file
        self._retry_delay = max(0.05, float(retry_delay))
        self._max_retry_delay = max(self._retry_delay, float(max_retry_delay))
        self._on_change: Callable[[ActiveChatSnapshot], None] | None = None
        self._task: asyncio.Task[None] | None = None
        self._connected: bool = False
        self._thread_id: str | None = None

    def snapshot(self) -> ActiveChatSnapshot:
        return ActiveChatSnapshot(
            target=self.target_id,
            thread_id=self._thread_id if self._connected else None,
            connected=self._connected,
        )

    def _emit(self) -> None:
        cb = self._on_change
        if cb is not None:
            cb(self.snapshot())

    def _set_state(self, *, connected: bool, thread_id: str | None) -> None:
        clean_tid = (thread_id or "").strip() or None if connected else None
        if self._connected == connected and self._thread_id == clean_tid:
            return
        self._connected = connected
        self._thread_id = clean_tid
        self._emit()

    async def start(self, on_change: Callable[[ActiveChatSnapshot], None]) -> None:
        await self.stop()
        self._on_change = on_change
        self._emit()
        if WEBSOCKETS_AVAILABLE:
            self._task = asyncio.create_task(
                self._run_loop(), name="triage-vii-chat-state"
            )

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        self._connected = False
        self._thread_id = None
        self._on_change = None

    def notify_opened(self, thread_id: str) -> None:
        tid = (thread_id or "").strip() or None
        if not tid:
            return
        # Optimistically reflect the open call immediately; Vii's push event confirms it.
        if self._on_change is not None:
            self._set_state(connected=True, thread_id=tid)

    async def _run_loop(self) -> None:
        assert websockets is not None and Subprotocol is not None
        backoff = self._retry_delay
        while True:
            token = read_vii_desktop_token(self._token_file)
            if not token:
                self._set_state(connected=False, thread_id=None)
                await asyncio.sleep(backoff)
                backoff = min(self._max_retry_delay, backoff * 1.5)
                continue

            ws_url = _http_to_ws_url(
                resolve_vii_server_url(self._server_url), "/ws/chat-state"
            )
            try:
                async with websockets.connect(
                    ws_url,
                    subprotocols=[Subprotocol("vii-token"), Subprotocol(token)],
                    open_timeout=3.0,
                    proxy=None,
                ) as ws:
                    backoff = self._retry_delay
                    self._set_state(connected=True, thread_id=self._thread_id)
                    async for raw in ws:
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except ValueError:
                            continue
                        if not isinstance(msg, dict):
                            continue
                        if msg.get("event") == "desktop.chat_state":
                            params = msg.get("params")
                            if isinstance(params, dict):
                                tid = extract_vii_thread_id(
                                    params.get("selected_session_id")
                                )
                                self._set_state(connected=True, thread_id=tid)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.debug("Vii chat-state stream disconnected (%s): %s", ws_url, exc)

            self._set_state(connected=False, thread_id=None)
            await asyncio.sleep(backoff)
            backoff = min(self._max_retry_delay, backoff * 1.5)


class ActiveChatCoordinator:
    """Hot-swaps `ChatStateAdapter`s based on `UserSettings.thread_open_target`."""

    def __init__(
        self,
        storage: StorageService,
        adapters: dict[str, ChatStateAdapter],
        *,
        default_target: str = "vii",
    ) -> None:
        self._storage = storage
        self._adapters = dict(adapters)
        self._default_target = default_target
        self._lock = asyncio.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._switch_task: asyncio.Task[None] | None = None
        self._started = False
        self._generation = 0
        self._mounted_target: str | None = None
        self._desired_target: str = self._resolve_target(default_target)
        self._current_snapshot = ActiveChatSnapshot(
            target=self._desired_target, thread_id=None, connected=False
        )

    def _resolve_target(self, raw: str | None) -> str:
        if raw and raw in self._adapters:
            return raw
        if self._default_target in self._adapters:
            return self._default_target
        if self._adapters:
            return next(iter(self._adapters))
        return raw or self._default_target

    @property
    def active_target(self) -> str:
        return self._desired_target

    def get_snapshot(self) -> ActiveChatSnapshot:
        return self._current_snapshot

    async def start(self) -> None:
        if self._started:
            return
        self._started = True
        self._loop = asyncio.get_running_loop()
        self._storage.config_store.add_on_changes_callback(self._on_config_changes)
        self._desired_target = self._resolve_target(
            self._storage.get_thread_open_target()
        )
        await self._reconcile_target()

    async def stop(self) -> None:
        if not self._started:
            return
        self._started = False
        self._storage.config_store.remove_on_changes_callback(self._on_config_changes)
        switch_task, self._switch_task = self._switch_task, None
        if switch_task is not None and not switch_task.done():
            switch_task.cancel()
            with suppress(asyncio.CancelledError):
                await switch_task
        async with self._lock:
            self._generation += 1
            if self._mounted_target is not None:
                adapter = self._adapters.get(self._mounted_target)
                self._mounted_target = None
                if adapter is not None:
                    await adapter.stop()
        self._loop = None

    def notify_opened(self, target_id: str, thread_id: str) -> None:
        adapter = self._adapters.get(target_id)
        if adapter is not None:
            adapter.notify_opened(thread_id)

    def _on_config_changes(self, delta: Delta, _origin: Origin | None = None) -> None:
        if not self._started:
            return
        if not any(c.entity_id == USER_SETTINGS_ID for c in delta.changes()):
            return
        next_target = self._resolve_target(self._storage.get_thread_open_target())
        if next_target == self._desired_target:
            return
        self._desired_target = next_target
        self._schedule_reconcile()

    def _schedule_reconcile(self) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return

        def _kick() -> None:
            if not self._started:
                return
            if self._switch_task is None or self._switch_task.done():
                self._switch_task = loop.create_task(
                    self._reconcile_target(), name="triage-active-chat-switch"
                )

        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            _kick()
        else:
            loop.call_soon_threadsafe(_kick)

    async def _reconcile_target(self) -> None:
        async with self._lock:
            while self._started and self._mounted_target != self._desired_target:
                old_target = self._mounted_target
                new_target = self._desired_target
                self._generation += 1
                gen = self._generation

                if old_target is not None:
                    old_adapter = self._adapters.get(old_target)
                    self._mounted_target = None
                    if old_adapter is not None:
                        await old_adapter.stop()

                if not self._started or new_target != self._desired_target:
                    continue

                new_adapter = self._adapters.get(new_target)
                self._mounted_target = new_target
                if new_adapter is None:
                    self._apply_snapshot(
                        gen,
                        ActiveChatSnapshot(
                            target=new_target, thread_id=None, connected=False
                        ),
                    )
                    continue

                def _on_adapter_change(
                    snap: ActiveChatSnapshot, *, expected_gen: int = gen
                ) -> None:
                    self._apply_snapshot(expected_gen, snap)

                await new_adapter.start(_on_adapter_change)
                self._apply_snapshot(gen, new_adapter.snapshot())

    def _apply_snapshot(self, generation: int, snap: ActiveChatSnapshot) -> None:
        if generation != self._generation:
            return
        self._current_snapshot = snap
        set_active_chat_state(
            self._storage.store,
            target=snap.target,
            thread_id=snap.thread_id,
            connected=snap.connected,
        )
