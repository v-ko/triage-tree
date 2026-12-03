"""Allow running via `python -m triage_tree_server.chat_window`."""

from triage_tree_server.chat_window.main import main

if __name__ == "__main__":
    raise SystemExit(main())
