"""Linux terminal workspace for the three interactive provider CLIs."""

import argparse
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import re
import readline  # Enables cursor editing and in-memory history for input() in a PTY.
import shlex
import shutil
import sqlite3
import subprocess
import sys
import time
import uuid

PROVIDERS = ("claude", "codex", "agy")
APPROACHES = (
    "Start with the smallest concrete example and work outward.",
    "Look for an assumption that could change the answer. Explore what follows if it changes.",
    "Start with someone affected by the result and what they need from it.",
    "Borrow an idea from a different field and check where the analogy holds.",
    "Begin with a practical constraint and explore what becomes possible within it.",
    "Compare the immediate result with what could happen over a longer time.",
    "Work backward from a surprising but plausible outcome to the conditions that could produce it.",
)
# Pasted text can contain literal cursor sequences even when the keyboard uses Readline.
TERMINAL_CONTROLS = re.compile(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1bO[ -?]*[@-~]|[\x00-\x09\x0b-\x1f\x7f-\x9f]")
MODULE = str(Path(__file__).resolve())
TMUX = ["tmux", "-L", "trio", "-f", "/dev/null"]


def tmux(*args, data=None):
    return subprocess.check_output([*TMUX, *args], input=data, text=True).strip()


def provider_environment(name):
    env = os.environ.copy()
    # tmux 3.2 supplies the attaching client's PATH when it spawns a pane.
    # Cockpit has a narrower PATH than the service that started Trio.
    if env.get("TMUX_PANE") and not shutil.which(name, path=env.get("PATH")):
        server_path = tmux("show-environment", "-g", "PATH").removeprefix("PATH=")
        if shutil.which(name, path=server_path):
            env["PATH"] = server_path
    state = Path.home() / ".trio" / "profiles"
    provider_keys = {
        "claude": ("ANTHROPIC_API_KEY",), "codex": ("OPENAI_API_KEY", "CODEX_API_KEY"),
        "agy": ("GEMINI_API_KEY", "GOOGLE_API_KEY"),
    }
    for other, keys in provider_keys.items():
        if other != name:
            for key in keys:
                env.pop(key, None)
    for key in ("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
                "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
                "OPENAI_BASE_URL"):
        env.pop(key, None)
    if name in ("claude", "codex"):
        profile = state / name
        profile.mkdir(mode=0o700, parents=True, exist_ok=True)
        env["CLAUDE_CONFIG_DIR" if name == "claude" else "CODEX_HOME"] = str(profile)
    return env


def provider(name, login=False):
    env = provider_environment(name)
    command = [name]
    if login:
        command += {"codex": ["login", "--device-auth"],
                    "claude": ["auth", "login", "--claudeai"], "agy": []}[name]
    elif name == "codex":
        # The web history reader uses the pane title to follow the active thread.
        command += ["-c", 'tui.terminal_title=["thread-id"]']
    os.execvpe(name, command, env)


def paste_prompt(target, message):
    buffer = "trio-" + uuid.uuid4().hex
    tmux("load-buffer", "-b", buffer, "-", data=message)
    try:
        tmux("paste-buffer", "-p", "-b", buffer, "-t", target)
    finally:
        tmux("delete-buffer", "-b", buffer)
    time.sleep(0.1)
    tmux("send-keys", "-t", target, "Enter")


def empty_editor(styled, marker):
    """Claude and Codex render editable suggestions in dim text at an empty cursor."""
    dim = False
    seen_marker = False
    for segment in re.split(r"(\x1b\[[0-9;]*m)", styled):
        if segment.startswith("\x1b["):
            for code in segment[2:-1].split(";"):
                if code in ("", "0", "22"):
                    dim = False
                elif code == "2":
                    dim = True
        elif segment.strip():
            text = segment.strip()
            if not seen_marker:
                if not text.startswith(marker):
                    return False
                seen_marker = True
                text = text[len(marker):].strip()
            if text and not dim:
                return False
    return seen_marker


def wait_for_editors(targets, timeout, *, dismiss_tips=False, fresh=False):
    """Latch startup readiness per provider PID, unless dispatch requires an idle, empty current editor."""
    deadline = time.monotonic() + timeout
    pending = dict(targets)
    dismissed = set()
    markers = {"claude": "❯", "codex": "›", "agy": ">"}
    while pending:
        rows = tmux("list-panes", "-t", next(iter(pending.values())), "-F",
                    "#{pane_id}|#{pane_pid}|#{@trio_input_ready}|#{pane_dead}|#{cursor_y}|#{cursor_x}|#{pane_in_mode}")
        positions = {row[0]: row[1:] for row in (line.split("|") for line in rows.splitlines())}
        for name, pane in list(pending.items()):
            if pane not in positions:
                return list(pending)
            pid, previously_ready, dead, y, x, pane_mode = positions[pane]
            if pid == previously_ready and not fresh:
                del pending[name]
                continue
            if dead == "1":
                return list(pending)
            if fresh and pane_mode == "1":
                continue
            # Keep blank leading rows: tmux coordinates are physical screen rows.
            screen = subprocess.check_output([*TMUX, "capture-pane", "-p", "-t", pane], text=True)
            lines = screen.splitlines()
            if not (0 <= int(y) < len(lines)) or not 1 <= int(x) <= 3:
                continue
            line = lines[int(y)].lstrip()
            if not re.match(re.escape(markers[name]) + r"(?:\s|$)", line):
                continue
            if re.match(r"\s*(?:\d+[.)]\s|(?:yes|no),\s)", line[1:], re.I):
                continue  # A highlighted setup choice can use the same arrow.
            if name in ("claude", "agy") and not any(
                    re.match(r"^[─━]{3,}", s.strip()) for s in lines[int(y)+1:int(y)+3]):
                continue
            if fresh:
                hint = line[1:].strip()
                if hint:
                    styled = tmux("capture-pane", "-ep", "-t", pane, "-S", y, "-E", y)
                    if name not in ("claude", "codex") or not empty_editor(styled, markers[name]):
                        continue
                footer = " ".join(lines[max(0, int(y)-3):]).casefold()
                if "esc to interrupt" in footer or "ctrl+c to interrupt" in footer:
                    continue
            if name == "agy" and dismiss_tips:
                tip = " ".join(screen.replace("┃", "").casefold().split())
                if "auto is now the default agent mode" in tip and "esc to dismiss" in tip:
                    if pane not in dismissed:
                        tmux("send-keys", "-t", pane, "Escape")
                        dismissed.add(pane)
                    continue
            tmux("set-option", "-p", "-t", pane, "@trio_input_ready", pid)
            del pending[name]
        if not pending or time.monotonic() >= deadline:
            break
        if fresh:
            pending = dict(targets)
        time.sleep(.12)
    return list(pending)


@contextmanager
def send_lock(room):
    filename = ".trio-web-send.lock" if room == "shared" else f".trio-web-send-{room}.lock"
    with (Path.home() / filename).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def broadcast(targets, selected, prompt, varied, rotation):
    from trio_transcripts import record_prompt
    room = tmux("display-message", "-p", "-t", os.environ["TMUX_PANE"], "#{session_name}")
    with send_lock(room):
        pending = wait_for_editors({name: targets[name] for name in selected}, 12)
        if pending:
            print("Prompt held. Check the input in " + ", ".join(pending) + ". Press ↑ then Enter to retry.", flush=True)
            return
        started = time.time()
        delivered = {}
        for offset, name in enumerate(selected):
            target = targets[name]
            try:
                if tmux("display-message", "-p", "-t", target, "#{pane_dead}") == "1":
                    print(f"{name} has exited. Skipped.")
                    continue
                message = prompt
                if varied:
                    approach = APPROACHES[(rotation + offset) % len(APPROACHES)]
                    message = f"{approach} Use this angle where it fits the request below.\n\n{prompt}"
                paste_prompt(target, message)
                delivered[name] = message
            except subprocess.CalledProcessError:
                print(f"Could not deliver to {name}. Check its pane.")
        if delivered:
            try:
                record_prompt(room, prompt, delivered, started_at=started)
            except (sqlite3.Error, OSError):
                print("Prompt sent. Transcript storage failed to record this turn.")


def composer(panes, selected=PROVIDERS):
    targets = dict(zip(PROVIDERS, panes))
    selected = list(selected)
    rotation = 0
    readline.parse_and_bind("set enable-bracketed-paste on")
    print(":to all | :to claude codex | :multi | :vary <prompt> | :quit", flush=True)
    while True:
        try:
            prompt = input(" + ".join(selected) + " > ")
            if prompt == ":quit":
                pane = os.environ["TMUX_PANE"]
                room = tmux("display-message", "-p", "-t", pane, "#{session_name}")
                remove_prompt_backup(room)
                tmux("kill-session", "-t", pane)
                return
            if prompt == ":to" or prompt.startswith(":to "):
                names = prompt.split()[1:]
                if names == ["all"]:
                    selected = list(PROVIDERS)
                elif names and all(name in targets for name in names):
                    selected = list(dict.fromkeys(names))
                else:
                    print("Choose all or one or more of claude, codex, agy.")
                continue
            varied = prompt == ":vary" or prompt.startswith(":vary ")
            if prompt in (":multi", ":vary"):
                print("End the prompt with a line containing only a period.")
                prompt = "\n".join(iter(lambda: input(), "."))
            elif varied:
                prompt = prompt[len(":vary "):]
            prompt = TERMINAL_CONTROLS.sub("", prompt)
            if not prompt.strip():
                continue
            broadcast(targets, selected, prompt, varied, rotation)
            if varied:
                rotation = (rotation + len(selected)) % len(APPROACHES)
        except KeyboardInterrupt:
            print()
        except EOFError:
            return


def local_command(*args):
    return "exec " + shlex.join([sys.executable, MODULE, *args])


def tag_composer(pane):
    tmux("select-pane", "-t", pane, "-T", "Shared prompt")
    tmux("set-option", "-p", "-t", pane, "@trio_role", "composer")


def add_synthesis_pane(prompt, agents):
    window_height, bottom_height = map(int, tmux("display-message", "-p", "-t", prompt,
                                                 "#{window_height} #{pane_height}").split())
    # The title/border between the two bottom panes needs an additional row.
    desired = max(6, window_height * 36 // 100 - 1)
    if bottom_height < desired:
        tmux("resize-pane", "-t", prompt, "-y", str(desired))
        bottom_height = int(tmux("display-message", "-p", "-t", prompt, "#{pane_height}"))
    height = max(2, min(window_height // 4, bottom_height - 4))
    pane = tmux("split-window", "-d", "-v", "-b", "-l", str(height), "-t", prompt,
                "-P", "-F", "#{pane_id}", local_command("_synthesis", *agents))
    tmux("select-pane", "-t", pane, "-T", "Synthesis")
    tmux("set-option", "-p", "-t", pane, "@trio_role", "synthesis")


def remove_prompt_backup(room):
    """Remove only the original composer explicitly retained for this room."""
    if not re.fullmatch(r"[A-Za-z0-9_-]+", room):
        return
    backup = "=backup-prompt-" + room
    exists = subprocess.run([*TMUX, "has-session", "-t", backup],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if exists.returncode:
        return
    owners = tmux("list-panes", "-s", "-t", backup + ":", "-F", "#{@trio_backup_for}").splitlines()
    if owners == [room]:
        tmux("kill-session", "-t", backup)


def upgrade_room(room):
    if not re.fullmatch(r"[A-Za-z0-9_-]+", room):
        raise SystemExit("Invalid tmux session name.")
    with (Path.home() / ".trio-web-create.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        rows = tmux("list-panes", "-t", "=" + room + ":", "-F",
                    "#{pane_left}|#{pane_id}|#{@trio_role}|#{pane_title}").splitlines()
        agents, composers, synthesis = [], [], []
        for row in rows:
            left, pane, role, title = row.split("|", 3)
            if role == "synthesis" or title == "Synthesis":
                synthesis.append(pane)
            elif role == "composer" or title == "Shared prompt":
                composers.append((pane, role))
            else:
                agents.append((int(left), pane))
        if len(agents) != 3 or len(composers) != 1 or len(synthesis) > 1:
            raise SystemExit("The window does not have a Trio workspace layout.")
        prompt, role = composers[0]
        agents = [pane for _, pane in sorted(agents)]
        if not synthesis:
            add_synthesis_pane(prompt, agents)
        if role == "composer":
            print("Synthesis and shared prompt are installed.")
            return

        # Leave legacy multiline input and drafts in their original panes.
        screen = tmux("capture-pane", "-p", "-J", "-t", prompt)
        last = screen.splitlines()[-1].strip() if screen else ""
        empty_prompt = re.fullmatch(r"((?:claude|codex|agy)(?: \+ (?:claude|codex|agy))*) >", last)
        if not empty_prompt:
            raise SystemExit("Synthesis installed. The shared prompt is busy or contains a draft. "
                             "Finish that input, then rerun --upgrade-room.")
        selected = empty_prompt.group(1).replace(" + ", ",")
        directory = tmux("display-message", "-p", "-t", prompt, "#{pane_current_path}")
        backup = "backup-prompt-" + room
        fresh = tmux("new-session", "-d", "-s", backup, "-c", directory, "-P", "-F", "#{pane_id}",
                     local_command("_compose", *agents, selected))
        try:
            tag_composer(fresh)
            tmux("set-option", "-p", "-t", prompt, "@trio_backup_for", room)
            # The exact old pane (including scrollback, readline history, and any
            # keystrokes arriving during the swap) remains in a detached backup.
            tmux("swap-pane", "-d", "-s", fresh, "-t", prompt)
        except BaseException:
            tmux("kill-session", "-t", "=" + backup)
            raise
        tmux("select-pane", "-t", prompt, "-T", "Previous shared prompt")
        print(f"Synthesis installed. Previous shared prompt preserved in {backup}.")


def workspace(directory, detached, *, session=None, label=None):
    size = shutil.get_terminal_size(fallback=(150, 40))
    session = session or "trio-" + uuid.uuid4().hex[:10]
    fmt = ["-P", "-F", "#{pane_id}"]
    cwd = ["-c", str(directory)]
    prompt = tmux("new-session", "-d", "-s", session, "-n", "Trio",
                  "-x", str(max(80, size.columns)), "-y", str(max(24, size.lines)),
                  *cwd, *fmt, "exec sleep infinity")
    try:
        tmux("set-window-option", "-t", prompt, "remain-on-exit", "on")
        tmux("set-window-option", "-t", prompt, "pane-border-status", "top")
        tmux("set-window-option", "-t", prompt, "pane-border-format", " #{pane_title} ")
        tmux("set-option", "-t", session, "mouse", "on")
        panes = []
        for name, split in zip(PROVIDERS, (["-v", "-b", "-p", "64"],
                                            ["-h", "-p", "66"], ["-h", "-p", "50"])):
            pane = tmux("split-window", "-d", "-t", panes[-1] if panes else prompt,
                        *split, *cwd, *fmt, local_command("_provider", name))
            panes.append(pane)
            tmux("select-pane", "-t", pane, "-T", name)
        tmux("respawn-pane", "-k", "-t", prompt, *cwd, local_command("_compose", *panes))
        tag_composer(prompt)
        add_synthesis_pane(prompt, panes)
        tmux("select-pane", "-t", prompt)
        # Open on the real editors. A blocked login must still be accessible to its owner.
        wait_for_editors(dict(zip(PROVIDERS, panes)), 10, dismiss_tips=True)
        if label is not None:
            tmux("set-option", "-t", prompt, "--", "@trio_label", label)
    except BaseException:
        tmux("kill-session", "-t", session)
        raise
    if label is None:
        print(f"Reattach with: tmux -L trio attach -t {session}", flush=True)
    if not detached:
        # The Trio server is independent of any outer tmux client.
        os.execvpe("tmux", [*TMUX, "attach-session", "-t", session],
                   {k: v for k, v in os.environ.items() if k != "TMUX"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-d", "--dir", type=Path, default=Path.cwd(), help="shared working directory")
    parser.add_argument("--detach", action="store_true", help="start without attaching a terminal")
    parser.add_argument("--upgrade-room", metavar="ROOM", help="add synthesis to a running Trio workspace")
    parser.add_argument("--login", choices=PROVIDERS, help="open one provider's private sign-in")
    args = parser.parse_args()
    if args.upgrade_room:
        upgrade_room(args.upgrade_room)
        return
    required = (args.login,) if args.login else ("tmux", *PROVIDERS)
    missing = [name for name in required if not shutil.which(name)]
    if missing:
        parser.error("Missing from PATH: " + ", ".join(missing))
    if args.login:
        provider(args.login, login=True)
    if not args.dir.is_dir():
        parser.error(f"Directory does not exist: {args.dir}")
    if not args.detach and not sys.stdin.isatty():
        parser.error("Use an interactive terminal or --detach.")
    workspace(args.dir.resolve(), args.detach)


if __name__ == "__main__":
    if sys.argv[1:2] == ["_provider"] and len(sys.argv) == 3 and sys.argv[2] in PROVIDERS:
        provider(sys.argv[2])
    elif sys.argv[1:2] == ["_compose"] and len(sys.argv) in (5, 6):
        selected = sys.argv[5].split(",") if len(sys.argv) == 6 else PROVIDERS
        composer(sys.argv[2:5], selected)
    elif sys.argv[1:2] == ["_synthesis"] and len(sys.argv) == 5:
        from trio_synthesis import run_pane
        run_pane(dict(zip(PROVIDERS, sys.argv[2:])))
    else:
        main()
