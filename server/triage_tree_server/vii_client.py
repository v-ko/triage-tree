"""HTTP client for opening T3 agent threads in Vii's local desktop server."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

DEFAULT_VII_SERVER_URL = "http://127.0.0.1:51177"
DEFAULT_VII_TOKEN_FILE = Path.home() / ".config" / "vii" / "desktop-token"


class ViiOpenError(RuntimeError):
    """Raised when TriageTree cannot open a chat thread in Vii."""

    def __init__(self, message: str, *, status_code: int = 503) -> None:
        super().__init__(message)
        self.status_code = status_code


@dataclass(frozen=True)
class ViiOpenResult:
    thread_id: str
    session_id: str
    found: bool
    popped_out: bool


def resolve_vii_server_url(server_url: str | None = None) -> str:
    raw = (server_url or os.environ.get("VII_SERVER_URL", "") or DEFAULT_VII_SERVER_URL).strip()
    return raw.rstrip("/")


def resolve_vii_token_file(token_file: Path | None = None) -> Path:
    if token_file is not None:
        return token_file
    env_path = os.environ.get("VII_DESKTOP_TOKEN_FILE", "").strip()
    if env_path:
        return Path(env_path).expanduser()
    config_dir = os.environ.get("VII_CONFIG_DIR", "").strip()
    if config_dir:
        return Path(config_dir).expanduser() / "desktop-token"
    xdg_config = os.environ.get("XDG_CONFIG_HOME", "").strip()
    if xdg_config:
        return Path(xdg_config).expanduser() / "vii" / "desktop-token"
    return DEFAULT_VII_TOKEN_FILE


def read_vii_desktop_token(token_file: Path | None = None) -> str:
    path = resolve_vii_token_file(token_file)
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def open_thread_in_vii(
    thread_id: str,
    *,
    server_url: str | None = None,
    token_file: Path | None = None,
    timeout: float = 3.0,
) -> ViiOpenResult:
    """Ask the running local Vii desktop app to open a T3 thread."""
    tid = (thread_id or "").strip()
    if not tid:
        raise ViiOpenError("thread_id is required", status_code=400)

    base_url = resolve_vii_server_url(server_url)
    token = read_vii_desktop_token(token_file)
    if not token:
        raise ViiOpenError(
            "Vii is not running (desktop token not found). "
            "Start Vii or switch open target to T3 Code in Settings.",
            status_code=503,
        )

    session_id = tid if tid.startswith("t3:") else f"t3:{tid}"
    url = f"{base_url}/sessions/open"
    payload = json.dumps({"session_id": session_id}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            raw_err = exc.read().decode("utf-8", errors="replace").strip()
            parsed = json.loads(raw_err)
            if isinstance(parsed, dict) and parsed.get("detail"):
                detail = str(parsed["detail"])
            else:
                detail = raw_err
        except Exception:
            detail = exc.reason or ""
        if exc.code == 401:
            raise ViiOpenError(
                "Vii rejected the local desktop token (try restarting Vii).",
                status_code=502,
            ) from exc
        raise ViiOpenError(
            f"Vii failed to open chat ({exc.code}): {detail or 'unknown error'}",
            status_code=502 if exc.code >= 500 else exc.code,
        ) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise ViiOpenError(
            f"Vii is not running at {base_url}. "
            "Start Vii or switch open target to T3 Code in Settings.",
            status_code=503,
        ) from exc
    except ValueError as exc:
        raise ViiOpenError("Vii returned an invalid JSON response.", status_code=502) from exc

    return ViiOpenResult(
        thread_id=tid,
        session_id=str(body.get("session_id") or session_id),
        found=bool(body.get("found", False)),
        popped_out=bool(body.get("popped_out", False)),
    )
