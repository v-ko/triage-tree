"""T3 Code thread URI schema, parsing, and canonicalization.

Canonical URI format:
    t3-thread://v2/<environmentId>/<threadId>

Accepted shorthands (normalized when local T3 environmentId is known):
    t3://thread/<threadId>
    t3-thread://<threadId>
    https://app.t3.codes/threads/<environmentId>/<threadId>
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote, unquote

_BAD_PERCENT_RE = re.compile(r"%(?![0-9a-fA-F]{2})")
_FILE_URI_RE = re.compile(r"^file://([^/?#]*)(/[^?#]*)(?:[?#].*)?$", re.IGNORECASE)
_WIN_DRIVE_PATH_RE = re.compile(r"^[A-Za-z]:[\\/]")
_WIN_URI_DRIVE_RE = re.compile(r"^/([A-Za-z]:)(/.*)?$")
_CANONICAL_RE = re.compile(
    r"^t3-thread://v2/(?P<env>[^/?#]+)/(?P<tid>[^/?#]+)/?$", re.IGNORECASE
)
_SHORT_T3_THREAD_RE = re.compile(
    r"^t3-thread://(?P<tid>[^/?#]+)/?$", re.IGNORECASE
)
_SHORT_T3_RE = re.compile(
    r"^t3://thread/(?P<tid>[^/?#]+)/?$", re.IGNORECASE
)
_WEB_T3_RE = re.compile(
    r"^https?://app\.t3\.codes/threads/(?P<env>[^/?#]+)/(?P<tid>[^/?#]+)/?$",
    re.IGNORECASE,
)
_DESKTOP_T3_RE = re.compile(
    r"^t3code(?:-[a-z]+)?://threads/(?P<env>[^/?#]+)/(?P<tid>[^/?#]+)/?$",
    re.IGNORECASE,
)


def _safe_unquote(segment: str) -> str | None:
    if _BAD_PERCENT_RE.search(segment):
        return None
    try:
        return unquote(segment, errors="strict")
    except UnicodeDecodeError:
        return None


@dataclass(frozen=True)
class T3ThreadRef:
    thread_id: str
    environment_id: str | None = None

    @property
    def canonical_uri(self) -> str:
        tid = quote(self.thread_id, safe="")
        if self.environment_id:
            env = quote(self.environment_id, safe="")
            return f"t3-thread://v2/{env}/{tid}"
        return f"t3-thread://{tid}"

    @property
    def web_url(self) -> str | None:
        if self.environment_id:
            env = quote(self.environment_id, safe="")
            tid = quote(self.thread_id, safe="")
            return f"https://app.t3.codes/threads/{env}/{tid}"
        return None

    @property
    def desktop_url(self) -> str | None:
        if self.environment_id:
            env = quote(self.environment_id, safe="")
            tid = quote(self.thread_id, safe="")
            return f"t3code://threads/{env}/{tid}"
        return None


def read_local_t3_environment_id(t3_home: Path | None = None) -> str | None:
    """Read the local T3 Code environment ID from ~/.t3/userdata/environment-id."""
    home = t3_home or Path(os.environ.get("T3CODE_HOME") or Path.home() / ".t3")
    env_file = home / "userdata" / "environment-id"
    try:
        raw = env_file.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return raw or None


def parse_t3_thread_uri(uri: str) -> T3ThreadRef | None:
    """Parse any supported T3 thread URI form into a T3ThreadRef, or None."""
    raw = (uri or "").strip()
    if not raw:
        return None

    m = _CANONICAL_RE.match(raw)
    if m:
        env = _safe_unquote(m.group("env"))
        tid = _safe_unquote(m.group("tid"))
        if env is None or tid is None:
            return None
        return T3ThreadRef(thread_id=tid, environment_id=env)

    m = _WEB_T3_RE.match(raw) or _DESKTOP_T3_RE.match(raw)
    if m:
        env = _safe_unquote(m.group("env"))
        tid = _safe_unquote(m.group("tid"))
        if env is None or tid is None:
            return None
        return T3ThreadRef(thread_id=tid, environment_id=env)

    m = _SHORT_T3_RE.match(raw) or _SHORT_T3_THREAD_RE.match(raw)
    if m:
        tid = _safe_unquote(m.group("tid"))
        if tid is None or tid.lower() == "v2":
            return None
        return T3ThreadRef(thread_id=tid, environment_id=None)

    return None


def parse_file_uri(uri: str) -> str | None:
    """Parse a local file:// URI or absolute POSIX/Windows path into a decoded local path, or None."""
    raw = (uri or "").strip()
    if not raw or "\x00" in raw:
        return None

    match = _FILE_URI_RE.match(raw)
    if match:
        host, raw_path = match.group(1), match.group(2)
        if host and host.lower() != "localhost":
            return None
        decoded = _safe_unquote(raw_path)
        if not decoded or "\x00" in decoded or not decoded.startswith("/"):
            return None
        win_match = _WIN_URI_DRIVE_RE.match(decoded)
        if win_match:
            drive, rest = win_match.group(1), win_match.group(2) or "/"
            win_path = f"{drive}{rest}"
            return win_path.replace("/", "\\") if os.name == "nt" else win_path
        return decoded

    if _WIN_DRIVE_PATH_RE.match(raw):
        return raw.replace("/", "\\") if os.name == "nt" else raw

    # Accept raw POSIX absolute paths (reject protocol-relative URLs like //example.com/foo)
    if raw.startswith("/") and not raw.startswith("//"):
        return raw

    return None


def to_canonical_file_uri(abs_path: str) -> str:
    """Encode an absolute POSIX or Windows drive path into a canonical file:///... URI."""
    if not abs_path or "\x00" in abs_path:
        raise ValueError("Canonical file URI requires an absolute path without NUL bytes")
    if _WIN_DRIVE_PATH_RE.match(abs_path):
        posix_rest = abs_path[2:].replace("\\", "/")
        encoded_rest = quote(posix_rest, safe="/-._~")
        return f"file:///{abs_path[:2]}{encoded_rest}"
    if not abs_path.startswith("/"):
        raise ValueError("Canonical file URI requires an absolute POSIX or Windows path without NUL bytes")
    encoded = quote(abs_path, safe="/-._~")
    return f"file://{encoded}"


def normalize_resource_uri(
    uri: str, *, local_environment_id: str | None = None
) -> str:
    """Normalize supported T3 thread URIs and local file paths/URIs to canonical form."""
    raw = (uri or "").strip()
    if not raw:
        raise ValueError("Resource URI must be a non-empty string")
    ref = parse_t3_thread_uri(raw)
    if ref is not None:
        env_id = ref.environment_id or local_environment_id or read_local_t3_environment_id()
        return T3ThreadRef(thread_id=ref.thread_id, environment_id=env_id).canonical_uri
    local_path = parse_file_uri(raw)
    if local_path is not None:
        return to_canonical_file_uri(local_path)
    return raw
