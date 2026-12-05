"""Extract completed, user-visible replies from the interactive providers."""

from contextlib import closing
from datetime import datetime
from functools import lru_cache
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import re
import sqlite3

UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def descriptors(pid):
    for fd in Path("/proc", str(pid), "fd").iterdir():
        try:
            yield Path(os.readlink(fd))
        except OSError:
            continue


def latest_json_rows(path, before=None):
    # Offsets at line boundaries stay stable while a provider appends later turns.
    with path.open("rb") as stream:
        end = stream.seek(0, os.SEEK_END)
        if before is not None:
            if not 0 <= before <= end:
                return
            end = before
        partial = b""
        while end:
            size = min(end, 65536)
            end -= size
            stream.seek(end)
            block = stream.read(size) + partial
            lines = block.split(b"\n")
            offset = end + len(block)
            partial = lines.pop(0) if end else b""
            for line in reversed(lines):
                offset -= len(line)
                if line:
                    try:
                        row = json.loads(line)
                    except (UnicodeError, ValueError):
                        pass
                    else:
                        if isinstance(row, dict):
                            yield offset, row
                offset -= 1


def claude_replies(path, before):
    # Claude can write different content blocks of one assistant message as
    # separate records. Keep their original order, excluding all private blocks.
    pending_id = None
    texts = []
    completed = False
    first_offset = 0
    for offset, row in latest_json_rows(path, before):
        if row.get("type") != "assistant" or row.get("isSidechain") or row.get("isApiErrorMessage"):
            continue
        message = row.get("message", {})
        if message.get("role") != "assistant":
            continue
        message_id = message.get("id") or offset
        if message_id != pending_id:
            if completed and texts:
                yield first_offset, "\n\n".join(reversed(texts))
            pending_id, texts, completed = message_id, [], False
        first_offset = offset
        completed = completed or message.get("stop_reason") == "end_turn"
        text = "\n\n".join(b["text"] for b in message.get("content", [])
                           if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))
        if text.strip():
            texts.append(text.strip())
    if completed and texts:
        yield first_offset, "\n\n".join(reversed(texts))


def json_replies(provider, path, before):
    if provider == "claude":
        yield from claude_replies(path, before)
        return
    legacy_complete = None
    for offset, row in latest_json_rows(path, before):
        event = row.get("payload")
        if not isinstance(event, dict):
            continue
        if row.get("type") == "event_msg" and event.get("type") in ("task_started", "task_complete"):
            if legacy_complete:
                yield legacy_complete
            msg = event.get("last_agent_message")
            legacy_complete = (offset, msg.strip()) if isinstance(msg, str) and msg.strip() else None
        elif (row.get("type") == "response_item" and event.get("type") == "message"
              and event.get("role") == "assistant" and event.get("phase") == "final_answer"):
            text = "\n\n".join(b["text"] for b in event["content"] if b.get("type") == "output_text")
            if text.strip():
                # The rollout usually mirrors the same answer in task_complete.
                legacy_complete = None
                yield offset, text.strip()
    if legacy_complete:
        yield legacy_complete


@lru_cache(maxsize=24)
def json_entries(provider, path, revision, before, count):
    return tuple(islice(json_replies(provider, path, before), count))


def read_entries(provider, path, before, count):
    if provider == "agy":
        return tuple(islice(antigravity_replies(path, before), count))
    stat = path.stat()
    return json_entries(provider, path, (stat.st_ino, stat.st_size, stat.st_mtime_ns), before, count)


def read_json_answer(provider, path):
    replies = read_entries(provider, path, None, 1)
    return replies[0][1] if replies else ""


def read_db(path):
    return closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.15))


def varint(data, pos):
    value = 0
    for shift in range(0, 70, 7):
        byte = data[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, pos
    raise ValueError("Invalid protobuf integer")


def byte_fields(data, wanted):
    """Read selected length-delimited fields from an Antigravity conversation step."""
    pos = 0
    while pos < len(data):
        tag, pos = varint(data, pos)
        field, wire = divmod(tag, 8)
        if wire == 0:
            _, pos = varint(data, pos)
        elif wire == 2:
            size, pos = varint(data, pos)
            if size > len(data) - pos:
                raise ValueError("Incomplete protobuf field")
            if field in wanted:
                yield field, data[pos:pos + size]
            pos += size
        elif wire in (1, 5):
            pos += 8 if wire == 1 else 4
        else:
            raise ValueError("Unsupported protobuf wire type")


def antigravity_replies(path, before):
    # A completed planner response (15) closes a turn when it is the last
    # step or the next step is user input (14). Exclude tool-call responses.
    with read_db(path) as db:
        rows = db.execute("""
            SELECT s.idx, s.step_payload FROM steps s LEFT JOIN steps n ON n.idx = s.idx + 1
            WHERE s.step_type = 15 AND s.status = 3 AND s.step_format = 0
              AND (n.idx IS NULL OR n.step_type = 14) AND (? IS NULL OR s.idx < ?)
              ORDER BY s.idx DESC
        """, (before, before))
        for index, step in rows:
            for _, response in byte_fields(step, {20}):
                fields = dict(byte_fields(response, {1, 7, 8}))
                if 7 not in fields:
                    text = (fields.get(8) or fields.get(1) or b"").decode().strip()
                    if text:
                        yield index, text
                        break


def antigravity_answer(path):
    return next((text for _, text in antigravity_replies(path, None)), "")


def codex_blocks(screen, completed_only=False):
    """Read only assistant prose under Codex's dim bullet, preserving message boundaries."""
    blocks = []
    current = None
    for line in screen.splitlines():
        plain = ANSI.sub("", line).rstrip()
        if re.match(r"^\x1b\[2m• ", line):
            current = [plain[2:]]
            if not completed_only:
                blocks.append(current)
        elif current is not None:
            if re.match(r"^\x1b\[2m  Worked for ", line):
                if completed_only:
                    blocks.append(current)
                current = None
            elif (plain and not plain.startswith("  ")) or plain.lstrip().startswith("Worked for "):
                current = None
            else:
                current.append(plain)
    return ["\n".join(lines).strip() for lines in reversed(blocks)]


def visible_answer(answer, block):
    # Daemon-backed TUIs share a profile. Match a complete piece of the
    # recorded reply to this pane's assistant text before returning that piece.
    def compact(text):
        return "".join(re.findall(r"\w", text)).casefold()

    visible = compact(block)
    closing = re.split(r"\n\s*\n", answer)[-1]
    for piece in dict.fromkeys((answer, closing)):
        for replacement in (r"\1", r"\2", r"\1 \2"):
            plain = re.sub(r"\[([^\]]+)\]\(([^()]+)\)", replacement, piece)
            key = compact(plain)
            if key and visible.endswith(key):
                return piece
    return ""


def process_started_ms(pid):
    # btime is rounded to whole seconds. The actual process tick is monotonic.
    stat = Path("/proc", str(pid), "stat").read_text().rsplit(")", 1)[1].split()
    boot = re.search(r"^btime (\d+)$", Path("/proc/stat").read_text(), re.M)
    return int(boot[1]) * 1000 + int(stat[19]) * 1000 // os.sysconf("SC_CLK_TCK")


def scoped_rollout(profile, thread_id, candidate):
    if not UUID.fullmatch(thread_id) or not candidate:
        return None
    path = Path(candidate).resolve()
    root = (profile / "sessions").resolve()
    if root in path.parents and path.name.endswith(thread_id + ".jsonl") and path.is_file():
        return path
    return None


def last_codex_render(profile, pid):
    # The TUI writes the public markdown render size under its own PID. Read
    # only the length and clock, never log bodies or events from the daemon.
    with read_db(profile / "logs_2.sqlite") as db:
        row = db.execute("""SELECT ts, ts_nanos,
                            CAST(substr(feedback_log_body, instr(feedback_log_body, 'source_len=') + 11) AS INTEGER)
                            FROM logs WHERE process_uuid GLOB ? AND target = 'codex_tui::app::agent_message_consolidation'
                            AND feedback_log_body LIKE '%source_len=%' ORDER BY id DESC LIMIT 1""",
                         (f"pid:{pid}:*",)).fetchone()
    return (row[0] + row[1] / 1e9, row[2]) if row else None


@lru_cache(maxsize=16)
def rendered_at(path, revision, offset, stamp, expected_bytes):
    # Match the write of the canonical final event to this specific TUI's
    # render, even if only the end of a long reply fits in the terminal.
    with path.open("rb") as stream:
        stream.seek(offset)
        row = json.loads(stream.readline())
    event = row.get("payload", {})
    if event.get("phase") != "final_answer" or event.get("role") != "assistant":
        return False
    text = "\n\n".join(b["text"] for b in event["content"] if b.get("type") == "output_text")
    written = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp()
    return expected_bytes == len(text.encode()) and abs(stamp - written) <= 0.25


def codex_path(profile, pid, screen, title):
    root = (profile / "sessions").resolve()
    for path in descriptors(pid):
        if path.name.startswith("rollout-") and path.suffix == ".jsonl" and root in path.resolve().parents:
            return path

    # New daemon-backed TUIs are launched with a thread-id-only terminal title.
    # An arbitrary project title containing a UUID is not a binding.
    args = Path("/proc", str(pid), "cmdline").read_bytes().split(b"\0")
    native_title = b'tui.terminal_title=["thread-id"]' in args
    with read_db(profile / "state_5.sqlite") as db:
        if native_title:
            # The TUI can prepend a braille spinner while a turn runs.
            match = re.fullmatch(r"(?:[\u2800-\u28ff]\s+)?(" + UUID.pattern + ")", (title or "").strip())
            if not match:
                return None
            thread_id = match[1]
            row = db.execute("SELECT rollout_path FROM threads WHERE id = ? AND originator = 'codex-tui'",
                             (thread_id,)).fetchone()
            return scoped_rollout(profile, thread_id, row[0]) if row else None

        started = process_started_ms(pid)
        cwd = os.readlink(Path("/proc", str(pid), "cwd"))
        try:
            render = last_codex_render(profile, pid)
        except sqlite3.Error:
            render = None

        # /new and /resume keep the TUI's PID. Check its latest public render
        # across all threads in this project that existed and were being written
        # at that instant. Reject timestamp/size collisions between candidates.
        if render and render[0] * 1000 >= started - 1000:
            stamp_ms = round(render[0] * 1000)
            candidates = db.execute("""SELECT id, rollout_path FROM threads
                        WHERE cwd = ? AND originator = 'codex-tui'
                        AND created_at_ms <= ? AND updated_at_ms >= ?""",
                        (cwd, stamp_ms + 1000, stamp_ms - 2000))
            matched = None
            for thread_id, candidate in candidates:
                path = scoped_rollout(profile, thread_id, candidate)
                if not path:
                    continue
                try:
                    recent = read_entries("codex", path, None, 1)
                    verified = recent and rendered_at(path, path.stat().st_mtime_ns, recent[0][0], *render)
                except (OSError, ValueError, KeyError):
                    continue
                if verified:
                    if matched is not None:
                        return None
                    matched = path
            if matched is not None:
                return matched

        # Older versions may not have a recorded render. For the initial
        # thread only, require unique launch timing and a full visible answer.
        rows = db.execute("""SELECT id, rollout_path FROM threads WHERE cwd = ? AND originator = 'codex-tui'
                             AND created_at_ms BETWEEN ? AND ? LIMIT 2""", (cwd, started - 1000, started + 8000)).fetchall()
    if len(rows) != 1:
        return None
    path = scoped_rollout(profile, *rows[0])
    blocks = codex_blocks(screen)
    if path and blocks:
        recent = read_entries("codex", path, None, 1)
        if recent:
            answer = recent[0][1]
            if len(re.findall(r"\w", answer)) >= 48 and visible_answer(answer, blocks[0]) == answer:
                return path
    return None


def conversation_path(name, pid, screen, title):
    home = Path.home()
    profile = home / ".trio/profiles" / name
    if name == "claude":
        meta = json.loads((profile / "sessions" / (str(pid) + ".json")).read_bytes())
        sid = meta["sessionId"]
        if UUID.fullmatch(sid) and meta["pid"] == pid:
            return next((profile / "projects").glob("*/" + sid + ".jsonl"), None)
    if name == "codex":
        return codex_path(profile, pid, screen, title)
    if name == "agy":
        root = home / ".gemini/antigravity-cli"
        for path in descriptors(pid):
            if path.parent == root / "presence" and path.suffix == ".lock" and UUID.fullmatch(path.stem):
                return root / "conversations" / (path.stem + ".db")
    return None


STORAGE_ERRORS = (OSError, KeyError, TypeError, IndexError, ValueError, sqlite3.Error)
UNRESOLVED = object()


def pane_answer(name, pid, screen, *, title=None, source=UNRESOLVED):
    try:
        path = conversation_path(name, pid, screen, title) if source is UNRESOLVED else source
        if path:
            replies = read_entries(name, path, None, 1)
            if replies:
                return replies[0][1]
    except STORAGE_ERRORS:
        pass
    if name == "codex":
        # If a legacy TUI cannot be bound to a thread, its own visibly
        # completed block still belongs to this pane. Do not import history.
        visible = codex_blocks(screen, completed_only=True)
        if visible:
            return visible[0]
    return ""


def pane_history(name, pid, screen, before=None, limit=8, *, title=None):
    """Page public replies, oldest first within the page, strictly before its cursor."""
    empty = {"replies": [], "more": False}
    try:
        path = conversation_path(name, pid, screen, title)
        if not path:
            return empty
        scope = hashlib.blake2s(os.fsencode(path), digest_size=12).hexdigest()
        offset = None
        if before is not None:
            match = re.fullmatch(r"([0-9a-f]{24}):([0-9]{1,19})", before)
            if not match or match[1] != scope:
                return empty
            offset = int(match[2])
        limit = max(1, min(limit, 32))
        records = read_entries(name, path, offset, limit + 1)
        return {"replies": [{"id": f"{scope}:{index}", "text": text}
                            for index, text in reversed(records[:limit])], "more": len(records) > limit}
    except STORAGE_ERRORS:
        return empty
