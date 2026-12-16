"""Shared HTTP/WebSocket security guards, error mappers, and blob helpers."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from fastapi import HTTPException, Request, WebSocket

from triage_tree_server.model import Suggestion
from triage_tree_server.t3_bridge import T3BridgeService, T3RpcError

LOCAL_HOST_RE = re.compile(
    r"^(?:127\.0\.0\.1|localhost|\[::1\]|testserver)(?::\d+)?$", re.IGNORECASE
)
LOCAL_ORIGIN_RE = re.compile(
    r"^https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$", re.IGNORECASE
)
LOOPBACK_CLIENT_HOSTS = {"127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost", "testclient"}
MAX_IMAGE_BLOB_BYTES = 15 * 1024 * 1024
IMAGE_EXT_MIME: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}


def sniff_image_format(data: bytes) -> tuple[str, str] | None:
    """Return canonical (extension, mime_type) from image magic bytes, or None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return (".png", "image/png")
    if data.startswith(b"\xff\xd8\xff"):
        return (".jpg", "image/jpeg")
    if data.startswith((b"GIF87a", b"GIF89a")):
        return (".gif", "image/gif")
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return (".webp", "image/webp")
    return None


def is_allowed_local_headers(headers: Any) -> bool:
    host = headers.get("host")
    if host is not None and not LOCAL_HOST_RE.match(host):
        return False
    origin = headers.get("origin")
    if origin is not None and not LOCAL_ORIGIN_RE.match(origin):
        return False
    return True


def require_local_http(request: Request) -> None:
    client_host = request.client.host if request.client is not None else None
    if client_host is not None and client_host.lower() not in LOOPBACK_CLIENT_HOSTS:
        raise HTTPException(
            status_code=403,
            detail="Only loopback clients are allowed.",
        )
    if not is_allowed_local_headers(request.headers):
        raise HTTPException(
            status_code=403,
            detail="Only loopback Host and Origin headers are allowed.",
        )


def is_local_ws(websocket: WebSocket) -> bool:
    client_host = websocket.client.host if websocket.client is not None else None
    if client_host is not None and client_host.lower() not in LOOPBACK_CLIENT_HOSTS:
        return False
    return is_allowed_local_headers(websocket.headers)


def require_t3_bridge(t3_bridge: T3BridgeService | None) -> T3BridgeService:
    if t3_bridge is None:
        raise HTTPException(status_code=503, detail="T3 bridge is disabled")
    return t3_bridge


@contextmanager
def translate_t3_errors() -> Iterator[None]:
    try:
        yield
    except ConnectionError as err:
        raise HTTPException(status_code=503, detail=str(err))
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err))
    except T3RpcError as err:
        raise HTTPException(status_code=502, detail=str(err))


@contextmanager
def translate_store_errors() -> Iterator[None]:
    try:
        yield
    except KeyError as err:
        raise HTTPException(status_code=404, detail=str(err))
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err))


def open_t3_desktop_link(deep_link: str) -> str:
    """Switch the running T3 Code desktop app to `deep_link` via CLI/scheme handler."""
    if sys.platform == "win32":
        os.startfile(deep_link)
        return "startfile"

    candidates: list[str] = ["t3code"]
    if sys.platform == "darwin":
        candidates.append("open")
    else:
        candidates.append("xdg-open")

    for name in candidates:
        exe = shutil.which(name)
        if exe:
            subprocess.Popen(
                [exe, deep_link],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            return os.path.basename(exe)

    raise RuntimeError("Neither 't3code' nor 'xdg-open' was found on PATH")


def serialize_suggestion(s: Suggestion) -> dict[str, Any]:
    return s.to_api_dict()
