"""Send structured requests and live pane snapshots over a Cockpit stream."""

import fcntl
import hashlib
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import select
import sqlite3
import subprocess
import sys
import time
import uuid

import trio_team
from trio_answers import ANSI, STORAGE_ERRORS, conversation_path, pane_answer
from trio_linux import APPROACHES, PROVIDERS, paste_prompt, remove_prompt_backup, send_lock, tmux, wait_for_editors, workspace
from trio_room_history import forget_room, sync_source
from trio_transcripts import latest_synthesis, record_prompt

ROOM = re.compile(r"room-[0-9a-f]{32}")
LEGACY_ROOM = re.compile(r"(?:previous-[0-9]{8}-[0-9]{4}|trio-[0-9a-f]{10})")


def room_id(value):
    return isinstance(value, str) and (value == "shared" or ROOM.fullmatch(value) or LEGACY_ROOM.fullmatch(value))


@contextmanager
def manage_lock():
    with (Path.home() / ".trio-web-create.lock").open("a") as edits:
        fcntl.flock(edits, fcntl.LOCK_EX)
        with (Path.home() / ".trio-workspace.lock").open("a") as supervisor:
            fcntl.flock(supervisor, fcntl.LOCK_EX)
            yield


def deleted_marker(name):
    return Path.home() / ".trio" / "deleted-sessions" / name


@contextmanager
def room_catalog():
    state = Path.home() / ".trio"
    state.mkdir(mode=0o700, exist_ok=True)
    with closing(sqlite3.connect(state / "web-sessions.sqlite")) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, label TEXT NOT NULL, created INTEGER NOT NULL)")
        yield db


def rooms():
    try:
        entries = tmux("list-sessions", "-F", "#{session_name}\t#{session_created}\t#{@trio_label}")
    except subprocess.CalledProcessError:
        entries = ""
    live = {}
    for row in entries.splitlines():
        name, _, tail = row.partition("\t")
        created, _, label = tail.partition("\t")
        if LEGACY_ROOM.fullmatch(name):
            try:
                agent_panes(name)
            except (ValueError, subprocess.CalledProcessError):
                continue
            date = datetime.fromtimestamp(int(created), timezone.utc)
            label = label or date.strftime("Session · %Y-%m-%d %H:%M UTC")
        elif name == "shared":
            label = label or "Main session"
        elif not (ROOM.fullmatch(name) and label):
            continue
        if not deleted_marker(name).exists():
            live[name] = (name, label, int(created))
    with room_catalog() as db:
        saved = {row[0]: row for row in db.execute("SELECT id,label,created FROM sessions")}
        missing = live.keys() - saved.keys()
        if missing:
            db.executemany("INSERT OR IGNORE INTO sessions VALUES(?,?,?)", (live[key] for key in missing))
            saved.update((key, live[key]) for key in missing)
    return [{"id": name, "label": label, "live": name in live}
            for name, label, _ in sorted(saved.values(), key=lambda r: (r[0] != "shared", r[2], r[0]))
            if not deleted_marker(name).exists()]


def checked_label(label):
    if not isinstance(label, str) or len(label) > 60 or any(not c.isprintable() for c in label):
        raise ValueError("Use a session name of up to 60 printable characters.")
    return label.strip()


def create_room(name, label):
    if not isinstance(name, str) or not ROOM.fullmatch(name):
        raise ValueError("Invalid session ID.")
    label = checked_label(label)
    with manage_lock():
        if deleted_marker(name).exists():
            raise ValueError("This session was deleted. Create a new session.")
        choices = rooms()
        for choice in choices:
            if choice["id"] == name:
                return {"id": name, "label": choice["label"]}
        labels = {choice["label"] for choice in choices}
        if not label:
            number = 2
            while f"Session {number}" in labels:
                number += 1
            label = f"Session {number}"
        if label in labels:
            raise ValueError("A session with that name is already open.")
        # Use the original workspace so the same files and CLI sign-ins are available.
        active = next((c for c in choices if c["live"]), None)
        directory = (tmux("display-message", "-p", "-t", "=" + active["id"] + ":", "#{session_path}")
                     if active else str(Path.home() / "workspace"))
        if not directory or not Path(directory).is_dir():
            raise ValueError("The workspace directory is unavailable.")
        workspace(Path(directory), True, session=name, label=label)
        rooms()
    return {"id": name, "label": label}


def edit_room(request):
    name, action = request.get("id"), request["type"]
    if not room_id(name):
        raise ValueError("Invalid session ID.")
    with manage_lock():
        choices = rooms()
        current = next((choice for choice in choices if choice["id"] == name), None)
        if current is None:
            if action == "delete" and deleted_marker(name).exists():
                remove_prompt_backup(name)
                forget_room(name)
                with room_catalog() as db:
                    db.execute("DELETE FROM sessions WHERE id=?", (name,))
                return
            raise ValueError("This session has already ended.")
        if action == "rename":
            label = checked_label(request.get("label"))
            if not label:
                raise ValueError("Enter a session name.")
            if label == current["label"]:
                return
            if any(choice["label"] == label for choice in choices):
                raise ValueError("A session with that name is already open.")
        if request.get("expectedLabel") != current["label"]:
            raise ValueError("The session name changed. Check the current name and try again.")
        if action == "rename":
            if current["live"]:
                tmux("set-option", "-t", "=" + name + ":", "--", "@trio_label", label)
            with room_catalog() as db:
                db.execute("UPDATE sessions SET label=? WHERE id=?", (label, name))
            return
        marker = deleted_marker(name)
        marker.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        marker.touch(mode=0o600)
        try:
            if current["live"]:
                tmux("kill-session", "-t", "=" + name)
        except subprocess.CalledProcessError:
            marker.unlink(missing_ok=True)
            raise
        remove_prompt_backup(name)
        forget_room(name)
        with room_catalog() as db:
            db.execute("DELETE FROM sessions WHERE id=?", (name,))


def agent_panes(room="shared"):
    entries = tmux("list-panes", "-t", "=" + room + ":", "-F",
                   "#{pane_left}|#{pane_id}|#{pane_dead}|#{pane_pid}|#{@trio_role}|#{pane_title}")
    panes = []
    composers = 0
    for entry in entries.splitlines():
        position, pane, dead, pid, role, title = entry.split("|", 5)
        if role == "synthesis" or title == "Synthesis":
            continue
        if title != "Shared prompt":
            panes.append((int(position), pane, dead == "1", int(pid), title))
        else:
            composers += 1
    if len(panes) != len(PROVIDERS) or composers != 1:
        raise ValueError("This session is unavailable.")
    return dict(zip(PROVIDERS, sorted(panes)))


MENU_KEYS = {
    "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right",
    "Tab": "Tab", "Space": "Space", "Enter": "Enter", "Escape": "Escape",
}


def choice_mode(text):
    tail = text.rstrip().rsplit("\n", 80)[-80:]
    footer = " ".join(" ".join(tail[-6:]).casefold().split())
    last_options = [line.strip() for line in tail[-2:]]
    if last_options in (["❯ 1. Submit answers", "2. Cancel"], ["1. Submit answers", "❯ 2. Cancel"]):
        return "review"
    if "navigate" in footer and "esc" in footer and ("space toggle" in footer or (
            "↑/↓ navigate" in footer and any(re.match(r"^\s*>?\s*\d+\. \[[ xX✓]\]", line) for line in tail))):
        return "toggle-submit" if "enter su" in footer else "toggle"
    if (("enter to select" in footer and "navigate" in footer)
            or ("navigate" in footer and ("→ next" in footer or "enter select" in footer) and "esc" in footer)):
        return "select"
    return None


def current_choice(pane):
    visible = tmux("capture-pane", "-p", "-J", "-t", pane)
    mode = choice_mode(visible)
    if not mode:
        return None
    selected = next((line.strip() for line in reversed(visible.splitlines())
                     if re.match(r"^\s*[❯›>]\s+\d+[.)]\s", line)), "")
    version = hashlib.blake2s((pane + "\n" + visible).encode(), digest_size=12).hexdigest()
    return {"version": version, "selected": selected, "mode": mode}


def menu_key(request, room):
    provider, key = request.get("provider"), request.get("key")
    if provider not in PROVIDERS or not isinstance(key, str) or key not in MENU_KEYS:
        raise ValueError("Invalid menu control.")
    with send_lock(room):
        _, pane, dead, _, _ = agent_panes(room)[provider]
        choice = None if dead else current_choice(pane)
        if not choice or choice["version"] != request.get("version"):
            raise ValueError("This menu changed. Check the current selection and try again.")
        if key == "Space" and not choice["mode"].startswith("toggle"):
            raise ValueError("This menu does not offer a toggle.")
        tmux("send-keys", "-t", pane, MENU_KEYS[key])


def size_detached_room(request, room):
    cols, rows = request.get("cols"), request.get("rows")
    if type(cols) is not int or type(rows) is not int or not (120 <= cols <= 480 and 40 <= rows <= 180):
        raise ValueError("Invalid pane dimensions.")
    target = "=" + room + ":"
    # resize-window implicitly sets window-size to manual. Restore its exact policy
    # in the same tmux command queue so later interactive terminals size normally.
    policy = tmux("show-options", "-wqv", "-t", target, "window-size")
    if policy not in ("", "latest", "largest", "smallest"):
        return
    restore = ("set-option -w -t " + target + " window-size " + policy if policy else
               "set-option -wu -t " + target + " window-size")
    tmux("if-shell", "-F", "-t", target,
         "#{&&:#{==:#{session_attached},0},#{==:#{window_linked},0}}",
         f"resize-window -t {target} -x {cols} -y {rows} ; {restore}")


def snapshot(last_answers=None, room="shared"):
    result = {}
    for name, (_, pane, dead, pid, title) in agent_panes(room).items():
        screen = tmux("capture-pane", "-e", "-p", "-J", "-S", "-400", "-t", pane)
        output = "\n".join(line.rstrip() for line in ANSI.sub("", screen).splitlines()).strip()
        source = collect_source(room, name, pid, screen, title)
        answer = pane_answer(name, pid, screen, title=title, source=source)
        if last_answers is not None:
            prior_pane, prior_pid, prior_answer = last_answers.get(name, (None, None, ""))
            if not answer and (pane, pid) == (prior_pane, prior_pid):
                answer = prior_answer
            last_answers[name] = (pane, pid, answer)
        result[name] = {"text": output[-32000:], "answer": answer, "exited": dead}
        if not dead and choice_mode(output):
            result[name]["choice"] = current_choice(pane)
    return result


def emit(message):
    print(json.dumps(message, ensure_ascii=False), flush=True)


def collect_source(room, provider, pid, screen, title):
    try:
        source = conversation_path(provider, pid, screen, title)
    except STORAGE_ERRORS:
        return None
    if source:
        try:
            sync_source(room, provider, source)
        except (OSError, sqlite3.Error):
            # A busy archive must not interrupt a live reply. Retry on the next poll.
            pass
    return source


def collect_workspaces():
    for choice in rooms():
        if not choice["live"]:
            continue
        room = choice["id"]
        try:
            for provider, (_, pane, dead, pid, title) in agent_panes(room).items():
                if not dead:
                    screen = tmux("capture-pane", "-e", "-p", "-J", "-S", "-400", "-t", pane) if provider == "codex" else ""
                    collect_source(room, provider, pid, screen, title)
        except (ValueError, subprocess.CalledProcessError):
            continue


def send(request, room="shared"):
    text = request.get("text")
    targets = request.get("targets")
    if not isinstance(text, str) or not text.strip() or len(text) > 8000:
        raise ValueError("Enter a prompt of up to 8,000 characters.")
    if any((ord(c) < 32 and c != "\n") or 127 <= ord(c) <= 159 for c in text):
        raise ValueError("The prompt contains unsupported characters.")
    if not isinstance(targets, list) or not targets or any(
        not isinstance(name, str) or name not in PROVIDERS for name in targets
    ):
        raise ValueError("Select at least one agent.")
    sent = {}
    with send_lock(room):
        panes = agent_panes(room)
        menus = [name for name in dict.fromkeys(targets) if not panes[name][2] and current_choice(panes[name][1])]
        if menus:
            raise ValueError("Choose an option in " + ", ".join(menus) + " or remove it from the recipients before sending.")
        pending = wait_for_editors({name: panes[name][1] for name in targets}, 12)
        if pending:
            raise ValueError("Check the input in " + ", ".join(pending) + ", then send your prompt again.")
        started_at = time.time()
        for index, name in enumerate(dict.fromkeys(targets)):
            _, pane, dead, _, _ = panes[name]
            if dead:
                continue
            prompt = text
            if request.get("vary") is True:
                approach = APPROACHES[index]
                prompt = f"{approach} Use this angle where it fits the request below.\n\n{text}"
            try:
                paste_prompt(pane, prompt)
            except subprocess.CalledProcessError:
                continue
            sent[name] = prompt
        if sent:
            try:
                record_prompt(room, text, sent, started_at=started_at)
            except (OSError, sqlite3.Error):
                # Delivery has succeeded. An archive failure must not resend it.
                print("Trio could not archive a submitted shared prompt.", file=sys.stderr)
    return list(sent)


def synthesis_pane(room):
    fmt = "#{@trio_role}|#{pane_top}|#{pane_height}|#{pane_width}|#{window_width}|#{pane_left}|#{pane_dead}|#{window_zoomed_flag}|#{pane_in_mode}"
    for line in tmux("list-panes", "-t", "=" + room + ":", "-F", fmt).splitlines():
        role, top, height, width, window_width, left, dead, zoom, mode = line.split("|")
        if role == "synthesis" and left == dead == zoom == mode == "0" and width == window_width:
            return {"top": int(top), "height": int(height), "width": int(width)}


def main(room="shared", *, catalog_only=False):
    if not room_id(room):
        raise SystemExit("Invalid session ID.")
    previous = None
    last_answers = {}
    pending = b""
    while True:
        try:
            choices = rooms()
        except (sqlite3.Error, subprocess.CalledProcessError, ValueError):
            choices = []
        selected = next((choice for choice in choices if choice["id"] == room), None)
        synthesis = None
        team = None
        geometry = None
        try:
            if catalog_only:
                panes = {}
                if selected and selected["live"]:
                    geometry = synthesis_pane(room)
            elif selected and selected["live"]:
                panes = snapshot(last_answers, room)
            else:
                panes = {}
        except (sqlite3.Error, subprocess.CalledProcessError, ValueError):
            panes = {}
        if selected and selected["live"] and (not catalog_only or geometry):
            try:
                team = trio_team.status(room)
                turn = latest_synthesis(room)
                if turn:
                    synthesis = {key: turn[key] for key in ("id", "state", "targets", "body", "error")}
                    synthesis["received"] = list(turn["replies"])
                    synthesis["prompt"] = turn["prompt"]
            except (OSError, sqlite3.Error):
                pass
        if (panes, choices, synthesis, geometry, team) != previous:
            extra = {"team": team} if team else {}
            if catalog_only:
                emit({"type": "sessions", "session": room, "sessions": choices,
                      "synthesisPane": geometry, "synthesis": synthesis, **extra})
            else:
                emit({"type": "panes", "session": room, "sessions": choices, "panes": panes,
                      "paneSizing": True, "synthesis": synthesis, **extra})
            previous = panes, choices, synthesis, geometry, team
        while select.select([sys.stdin], [], [], 0.6)[0]:
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                return
            pending += chunk
            if len(pending) > 128 * 1024:
                return
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                try:
                    request = json.loads(line)
                    if not isinstance(request, dict):
                        raise ValueError("Invalid prompt.")
                    action = request.get("type")
                    if catalog_only and action not in ("create", "rename", "delete", "coordinate"):
                        raise ValueError("Unknown session action.")
                    if action in ("menu-key", "pane-size"):
                        try:
                            if not selected or not selected["live"]:
                                raise ValueError("This session is unavailable.")
                            if action == "menu-key":
                                menu_key(request, room)
                            else:
                                size_detached_room(request, room)
                        except (ValueError, subprocess.CalledProcessError) as error:
                            emit({"type": "pane-error", "session": room, "provider": request.get("provider"),
                                  "message": str(error) if type(error) is ValueError else "The pane is unavailable."})
                        else:
                            if action == "menu-key":
                                emit({"type": "menu-key-sent", "session": room, "provider": request["provider"]})
                    elif action == "coordinate":
                        try:
                            if not selected or not selected["live"]:
                                raise ValueError("This session is unavailable.")
                            trio_team.start(room, request, agent_panes(room))
                        except (ValueError, OSError, sqlite3.Error, subprocess.CalledProcessError) as error:
                            emit({"type": "team_error", "session": room, "message": str(error) if type(error) is ValueError
                                  else "Could not start this round. Check the session and try again."})
                        else:
                            emit({"type": "team_started", "session": room, "id": request["id"]})
                    elif action in ("rename", "delete"):
                        try:
                            if action == "delete" and request.get("confirmed") is not True:
                                raise ValueError("Confirm the deletion first.")
                            edit_room(request)
                        except (ValueError, OSError, sqlite3.Error, subprocess.CalledProcessError) as error:
                            emit({"type": "edit_error", "message": str(error) if isinstance(error, ValueError)
                                  else "Could not update the session. Please retry."})
                        else:
                            emit({"type": "edited", "action": action, "id": request["id"], "sessions": rooms()})
                    elif action == "history":
                        emit({"type": "history_error", "session": room, "provider": request.get("provider"),
                              "requestId": request.get("requestId"), "message": "Saved transcripts require the owner login."})
                    elif action == "create":
                        try:
                            created = create_room(request.get("id"), request.get("label", ""))
                        except (ValueError, OSError, subprocess.CalledProcessError) as error:
                            emit({"type": "create_error", "message": str(error) if isinstance(error, ValueError)
                                  else "Could not start the session. Try again."})
                        else:
                            emit({"type": "created", "session": created})
                    else:
                        if not selected or not selected["live"]:
                            raise ValueError("This session is unavailable.")
                        emit({"type": "sent", "targets": send(request, room)})
                except (OSError, ValueError, subprocess.CalledProcessError) as error:
                    message = str(error) if isinstance(error, ValueError) and not isinstance(error, json.JSONDecodeError) else "Could not send the prompt."
                    emit({"type": "error", "message": message})
            break


if __name__ == "__main__":
    if sys.argv[1:2] == ["--catalog"] and len(sys.argv) == 3:
        main(sys.argv[2], catalog_only=True)
    elif sys.argv[1:] == ["--collect-once"]:
        collect_workspaces()
    elif sys.argv[1:] == ["--default-room"]:
        choices = [c for c in rooms() if c["live"]]
        print(choices[0]["id"] if choices else create_room("room-" + uuid.uuid4().hex, "")["id"])
    elif sys.argv[1:2] == ["--attach"] and len(sys.argv) == 3:
        name = sys.argv[2]
        if not room_id(name) or not any(choice["id"] == name and choice["live"] for choice in rooms()):
            raise SystemExit("This session has ended.")
        os.execvp("tmux", ["tmux", "-L", "trio", "attach-session", "-t", "=" + name])
    else:
        main(sys.argv[1] if len(sys.argv) == 2 else "shared")
