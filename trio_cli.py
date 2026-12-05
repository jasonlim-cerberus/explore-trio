#!/usr/bin/env python3
"""
trio — Launch the Trio 3-agent workspace (Claude Code, Codex, Antigravity).

By default, opens the native Trio Electron window with a real macOS <textarea>
prompt bar at the top (so multi-line editing, click-to-place-cursor, select-all,
Cmd+Backspace, Option+Arrows, and Shift+Enter work like any native text box) and
3 side-by-side xterm.js panes below in your current working directory.

Pass `--quad` (or invoke this script through a symlink named `quad`) for Quad mode.
"""

import argparse
import json
import os
import re
import subprocess
import sys

TRIO_APP_DIR = os.path.dirname(os.path.realpath(__file__))
STATE_DIR = os.environ.get("TRIO_STATE_DIR") or os.path.join(os.path.expanduser("~"), ".trio")
SAVED_SESSIONS_DIR = os.path.join(STATE_DIR, "saved-sessions")
ELECTRON_BIN = os.path.join(TRIO_APP_DIR, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron")

UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
LINE_RE = re.compile(r"^(?:[-*•]\s*)?(?:\d+\s*·\s*)?(claude(?:\s*code)?|codex|antigravity|agy)\s*:\s*(.+)$", re.IGNORECASE)
NAME_LINE_RE = re.compile(r"^(?:[-*•]\s*)?(?:name|session(?:\s*name)?|trio(?:\s*session)?)\s*:\s*(.+)$", re.IGNORECASE)


def parse_sessions_text(text: str) -> dict[str, str]:
    parsed: dict[str, str] = {}
    if not text:
        return parsed
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        m = LINE_RE.match(line)
        if not m:
            nm = NAME_LINE_RE.match(line)
            if nm:
                nval = nm.group(1).strip().strip("\"'")
                if nval:
                    parsed["_name"] = nval
            continue
        key_raw = m.group(1).lower()
        val = m.group(2).strip().strip("{}<>[]()\"'").strip()
        if not val or val.lower().startswith("(no session") or val.lower() in ("none", "n/a"):
            continue
        u = UUID_RE.search(val)
        if u:
            val = u.group(0)
        if key_raw.startswith("claude"):
            parsed["claude"] = val
        elif key_raw == "codex":
            parsed["codex"] = val
        elif key_raw in ("antigravity", "agy"):
            parsed["agy"] = val
    return parsed


def resolve_load_source(spec: str) -> tuple[dict[str, str], str]:
    """Resolve a load specification ('clipboard', 'latest', file path, or inline 3-line block)
    into ({'claude': ..., 'codex': ..., 'agy': ...}, saved_cwd_if_any)."""
    saved_cwd = ""
    if spec == "latest":
        latest_json = os.path.join(SAVED_SESSIONS_DIR, "latest.json")
        latest_txt = os.path.join(SAVED_SESSIONS_DIR, "latest.txt")
        if os.path.exists(latest_json):
            try:
                with open(latest_json, "r", encoding="utf-8") as f:
                    data = json.load(f)
                saved_cwd = data.get("cwd", "")
                sessions = {k: v for k, v in (data.get("sessions") or {}).items() if v}
                if data.get("name"):
                    sessions["_name"] = str(data["name"]).strip()
                if sessions:
                    return sessions, saved_cwd
            except Exception:
                pass
        if os.path.exists(latest_txt):
            with open(latest_txt, "r", encoding="utf-8") as f:
                return parse_sessions_text(f.read()), saved_cwd
        return {}, saved_cwd

    if spec == "clipboard":
        try:
            clip = subprocess.check_output(["/usr/bin/pbpaste"], text=True)
        except Exception:
            clip = ""
        parsed = parse_sessions_text(clip)
        if parsed:
            return parsed, saved_cwd
        # Fallback to latest saved if clipboard didn't have a 3-line block
        return resolve_load_source("latest")

    expanded = os.path.expanduser(spec)
    if os.path.isfile(expanded):
        with open(expanded, "r", encoding="utf-8") as f:
            return parse_sessions_text(f.read()), saved_cwd

    return parse_sessions_text(spec), saved_cwd


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="trio",
        description="Open a 3-agent workspace (Claude Code, Codex, Antigravity) with a top Prompt Broadcast Bar.",
    )
    parser.add_argument("prompt", nargs="*", help="Optional initial prompt (or 3-line session ID block to load)")
    parser.add_argument("-d", "--dir", default=None, help="Working directory for the 3 agents (default: current directory)")
    parser.add_argument("-n", "--name", default="", help="Optional name for this Trio session (shown in top bar and synced to Agent OneTab)")
    parser.add_argument(
        "--account",
        choices=["me", "work", "alt"],
        default="me",
        help="Which Claude Code account config to use (me=~/.claude, work=~/.claude-work, alt=~/.claude-alt)",
    )
    parser.add_argument(
        "-l",
        "--load",
        nargs="?",
        const="clipboard",
        default=None,
        help="Load 3-agent session IDs from 'Claude Code: ... / Codex: ... / Antigravity: ...' format (pass text, file path, 'latest', or omit value to read clipboard)",
    )
    parser.add_argument(
        "--resume-latest",
        action="store_true",
        help="Load the most recently saved Trio session IDs from ~/.trio/saved-sessions/latest.json",
    )
    parser.add_argument("--claude-id", default="", help="Resume a specific Claude Code session ID")
    parser.add_argument("--codex-id", default="", help="Resume a specific Codex session ID")
    parser.add_argument("--agy-id", default="", help="Resume a specific Antigravity conversation ID")
    parser.add_argument(
        "--theme",
        choices=["light", "dark"],
        default="",
        help="Start Trio in light or dark mode (persisted in layout-state.json)",
    )
    parser.add_argument(
        "--light",
        action="store_true",
        help="Shorthand for --theme light",
    )
    parser.add_argument(
        "--dark",
        action="store_true",
        help="Shorthand for --theme dark",
    )
    parser.add_argument(
        "--split",
        choices=["vertical", "horizontal", "columns", "rows"],
        default="",
        help="Split orientation: vertical (side-by-side columns) or horizontal (stacked rows)",
    )
    parser.add_argument(
        "-H",
        "--horizontal",
        action="store_true",
        help="Start in horizontal split mode (stacked rows)",
    )
    parser.add_argument(
        "-V",
        "--vertical",
        action="store_true",
        help="Start in vertical split mode (side-by-side columns)",
    )
    parser.add_argument(
        "--hide",
        action="append",
        default=[],
        help="Hide specific agent pane(s) on launch (e.g. --hide agy, --hide codex, --hide claude)",
    )
    parser.add_argument(
        "--only",
        default="",
        help="Show only the specified agent pane(s) on launch (e.g. --only claude,codex)",
    )
    parser.add_argument(
        "--show-all",
        action="store_true",
        help="Show all 3 agent panes on launch",
    )
    parser.add_argument(
        "--quad",
        action="store_true",
        help="Open Quad mode: 3 closed agents + 4 default-hidden lazy-spawned Tinfoil private models",
    )
    parser.add_argument(
        "--wait",
        action="store_true",
        help="Wait for the Trio window to close before returning to the shell",
    )

    args = parser.parse_args()

    # Support `trio load [spec]` or `trio "Claude Code: ...\nCodex: ...\nAntigravity: ..."`
    raw_joined = " ".join(args.prompt).strip()
    raw_multiline = "\n".join(args.prompt).strip()
    resume_ids: dict[str, str] = {}
    saved_cwd = ""

    if args.prompt and args.prompt[0].lower() == "load":
        rest = "\n".join(args.prompt[1:]).strip() or "clipboard"
        resume_ids, saved_cwd = resolve_load_source(rest)
        initial_prompt = ""
    elif args.resume_latest:
        resume_ids, saved_cwd = resolve_load_source("latest")
        initial_prompt = raw_joined
    elif args.load is not None:
        resume_ids, saved_cwd = resolve_load_source(args.load)
        initial_prompt = raw_joined
    else:
        # Check if positional args themselves are a 3-line session block
        candidate = parse_sessions_text(raw_multiline) or parse_sessions_text(raw_joined)
        if candidate and any(k in raw_JoinedOrMulti(raw_joined, raw_multiline).lower() for k in ("claude code:", "codex:", "antigravity:")):
            resume_ids = candidate
            initial_prompt = ""
        else:
            initial_prompt = raw_joined

    if args.claude_id:
        resume_ids["claude"] = args.claude_id.strip()
    if args.codex_id:
        resume_ids["codex"] = args.codex_id.strip()
    if args.agy_id:
        resume_ids["agy"] = args.agy_id.strip()

    target_dir = args.dir or saved_cwd or os.getcwd()
    cwd = os.path.abspath(os.path.expanduser(target_dir))
    if not os.path.isdir(cwd):
        print(f"Error: directory does not exist: {cwd}", file=sys.stderr)
        return 1

    if not os.path.exists(ELECTRON_BIN):
        print(f"Error: Electron not found. Run `npm install` in {TRIO_APP_DIR} first.", file=sys.stderr)
        return 1

    session_name = (args.name or resume_ids.pop("_name", "") or "").strip()

    env = os.environ.copy()
    env.pop("ELECTRON_RUN_AS_NODE", None)
    if args.quad or os.path.basename(sys.argv[0]).lower() == "quad":
        env["TRIO_MODE"] = "quad"
    else:
        env.pop("TRIO_MODE", None)
    env["TRIO_CWD"] = cwd
    env["TRIO_INITIAL_PROMPT"] = initial_prompt
    env["TRIO_CLAUDE_ACCOUNT"] = args.account
    if session_name:
        env["TRIO_SESSION_NAME"] = session_name
    else:
        env.pop("TRIO_SESSION_NAME", None)
    chosen_theme = "light" if args.light else ("dark" if args.dark else args.theme)
    if chosen_theme:
        env["TRIO_THEME"] = chosen_theme
    chosen_split = (
        "horizontal"
        if (args.horizontal or args.split in ("horizontal", "rows"))
        else ("vertical" if (args.vertical or args.split in ("vertical", "columns")) else "")
    )
    if chosen_split:
        env["TRIO_SPLIT_DIRECTION"] = chosen_split

    if args.show_all:
        env["TRIO_HIDDEN_PANES"] = "none"
    elif args.only:
        only_set = parse_agent_list([args.only])
        if only_set:
            hidden_list = [a for a in ("claude", "codex", "agy") if a not in only_set]
            env["TRIO_HIDDEN_PANES"] = ",".join(hidden_list) or "none"
    elif args.hide:
        hidden_set = parse_agent_list(args.hide)
        if hidden_set:
            env["TRIO_HIDDEN_PANES"] = ",".join(a for a in ("claude", "codex", "agy") if a in hidden_set)
    if resume_ids.get("claude"):
        env["TRIO_RESUME_CLAUDE"] = resume_ids["claude"]
    if resume_ids.get("codex"):
        env["TRIO_RESUME_CODEX"] = resume_ids["codex"]
    if resume_ids.get("agy"):
        env["TRIO_RESUME_AGY"] = resume_ids["agy"]

    if args.wait:
        return subprocess.call([ELECTRON_BIN, TRIO_APP_DIR], env=env, cwd=cwd)

    subprocess.Popen(
        [ELECTRON_BIN, TRIO_APP_DIR],
        env=env,
        cwd=cwd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    short_cwd = cwd.replace(os.path.expanduser("~"), "~")
    if resume_ids:
        print(f"Opened Trio window in {short_cwd} resuming:")
        print(f"Claude Code: {resume_ids.get('claude', '(new)')}")
        print(f"Codex: {resume_ids.get('codex', '(new)')}")
        print(f"Antigravity: {resume_ids.get('agy', '(new)')}")
    else:
        print(f"Opened Trio window in {short_cwd} (Claude Code + Codex + Antigravity)")
    return 0


def raw_JoinedOrMulti(a: str, b: str) -> str:
    return f"{a}\n{b}"


def parse_agent_list(items: list[str]) -> set[str]:
    result: set[str] = set()
    for item in items:
        cleaned = item.lower().replace("claude code", "claude")
        for tok in re.split(r"[\s,+|/]+", cleaned):
            if tok in ("claude", "c", "1"):
                result.add("claude")
            elif tok in ("codex", "x", "2"):
                result.add("codex")
            elif tok in ("antigravity", "agy", "a", "3"):
                result.add("agy")
    return result


if __name__ == "__main__":
    if sys.platform.startswith("linux") and os.path.basename(sys.argv[0]) != "quad":
        from trio_linux import main as linux_main
        raise SystemExit(linux_main())
    raise SystemExit(main())
