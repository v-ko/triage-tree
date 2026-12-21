#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_DIR"

OLD_HEAD="$(git rev-parse HEAD)"
BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || true)"
UPSTREAM="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"

if [[ -n "$UPSTREAM" ]]; then
    git fetch --quiet "${UPSTREAM%%/*}" "${UPSTREAM#*/}" || true
    BEHIND="$(git rev-list --count "HEAD..$UPSTREAM" 2>/dev/null || echo 0)"
    if [[ "$BEHIND" -gt 0 ]]; then
        if [[ -n "$(git status --porcelain)" && "${SIVKIT_ALLOW_DIRTY:-0}" != "1" ]]; then
            echo "Refusing to pull: working tree has uncommitted changes." >&2
            exit 2
        fi
        git pull --ff-only
    fi
fi

NEW_HEAD="$(git rev-parse HEAD)"
DIST_INDEX="$REPO_DIR/server/triage_tree_server/_web_app_dist/index.html"

NEED_WEB_BUILD=0
NEED_NPM_CI=0
NEED_PIP_INSTALL=0

if [[ ! -f "$DIST_INDEX" || "${FORCE_BUILD:-0}" == "1" ]]; then
    NEED_WEB_BUILD=1
fi

if [[ "$OLD_HEAD" != "$NEW_HEAD" ]]; then
    CHANGED_FILES="$(git diff --name-only "$OLD_HEAD" "$NEW_HEAD")"
    if printf '%s\n' "$CHANGED_FILES" | grep -q '^web-app/'; then
        NEED_WEB_BUILD=1
    fi
    if printf '%s\n' "$CHANGED_FILES" | grep -q '^web-app/package-lock\.json$'; then
        NEED_NPM_CI=1
    fi
    if printf '%s\n' "$CHANGED_FILES" | grep -q '^server/pyproject\.toml$'; then
        NEED_PIP_INSTALL=1
    fi
else
    # Also rebuild web bundle if web-app has local edits newer than dist
    if [[ -n "$(git status --porcelain -- web-app/)" ]]; then
        NEED_WEB_BUILD=1
    fi
fi

if [[ "$NEED_NPM_CI" == "1" ]]; then
    echo "Installing web-app dependencies (npm ci)..."
    (cd "$REPO_DIR/web-app" && npm ci)
fi

if [[ "$NEED_WEB_BUILD" == "1" ]]; then
    echo "Building web-app bundle..."
    (cd "$REPO_DIR/web-app" && npm run build)
fi

if [[ "$NEED_PIP_INSTALL" == "1" ]]; then
    TT_BIN="$(readlink -f "$HOME/.local/bin/triage-tree" 2>/dev/null || command -v triage-tree || true)"
    if [[ -n "$TT_BIN" ]]; then
        PIP_BIN="$(dirname "$TT_BIN")/pip"
        if [[ -x "$PIP_BIN" ]]; then
            echo "Refreshing editable server package via $PIP_BIN..."
            "$PIP_BIN" install -e "$REPO_DIR/server" --no-build-isolation --no-deps
        fi
    fi
fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user list-unit-files triage-tree.service >/dev/null 2>&1; then
    echo "Restarting triage-tree.service..."
    systemctl --user restart triage-tree.service
fi

echo "Deployed triage-tree ($BRANCH @ ${NEW_HEAD:0:7})."
