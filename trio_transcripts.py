"""Public Trio transcripts, stored in the existing private archive for each room."""

from contextlib import closing, contextmanager
from datetime import datetime
import hashlib
import json
import re
import sqlite3
import time
import uuid

from trio_answers import byte_fields, read_db, varint
from trio_room_history import archive_path, initialize
from trio_private_archive import cutover, fingerprint

PROVIDERS = ("claude", "codex", "agy")
MATCH_WINDOW_MS = 300_000
SCHEMA = """
CREATE TABLE IF NOT EXISTS transcript_turns(
    id TEXT PRIMARY KEY, prompt TEXT NOT NULL, created_ms INTEGER NOT NULL,
    shared INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'historical',
    synthesis TEXT, error TEXT, claim TEXT, expires REAL);
CREATE TABLE IF NOT EXISTS transcript_deliveries(
    turn_id TEXT NOT NULL, provider TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(turn_id,provider));
CREATE TABLE IF NOT EXISTS transcript_inputs(
    provider TEXT, path TEXT, native_offset INTEGER, turn_id TEXT, body TEXT,
    created_ms INTEGER NOT NULL, PRIMARY KEY(provider,path,native_offset));
CREATE INDEX IF NOT EXISTS transcript_inputs_turn ON transcript_inputs(turn_id,provider);
CREATE TABLE IF NOT EXISTS transcript_sources(
    provider TEXT, path TEXT, revision TEXT, cursor INTEGER, inode INTEGER,
    PRIMARY KEY(provider,path));
CREATE TABLE IF NOT EXISTS transcript_codex_events(
    path TEXT, native_offset INTEGER, kind TEXT, item TEXT, task TEXT,
    PRIMARY KEY(path,native_offset));
CREATE INDEX IF NOT EXISTS transcript_codex_items ON transcript_codex_events(path,kind,item,task);
CREATE TABLE IF NOT EXISTS transcript_finals(reply_id INTEGER PRIMARY KEY, turn_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS transcript_final_turn ON transcript_finals(turn_id);
CREATE VIEW IF NOT EXISTS transcript_index AS
    SELECT id,prompt,created_ms,state FROM transcript_turns UNION ALL
    SELECT 'reply-'||r.id,NULL,0,'historical' FROM replies r
    WHERE NOT EXISTS(SELECT 1 FROM transcript_finals f WHERE f.reply_id=r.id);
CREATE VIEW IF NOT EXISTS transcript_messages AS
    SELECT id AS turn_id,'user' AS role,prompt AS body,0 AS sequence FROM transcript_turns UNION ALL
    SELECT f.turn_id,r.provider,r.body,r.id FROM transcript_finals f JOIN replies r ON f.reply_id=r.id UNION ALL
    SELECT 'reply-'||r.id,r.provider,r.body,r.id FROM replies r
    WHERE NOT EXISTS(SELECT 1 FROM transcript_finals f WHERE f.reply_id=r.id) UNION ALL
    SELECT id,'synthesis',synthesis,0 FROM transcript_turns WHERE synthesis IS NOT NULL;
"""


def ensure_schema(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='transcript_messages'").fetchone():
        db.executescript(SCHEMA)
    db.execute("""CREATE TABLE IF NOT EXISTS removed_replies(
               provider TEXT, path TEXT, native_offset INTEGER, PRIMARY KEY(provider,path,native_offset))""")


def remove_turns(db, ids):
    """Erase message bodies. Keep native offsets so a later source rescan skips them."""
    db.execute("PRAGMA secure_delete=ON")
    for ident in ids:
        reply_rows = db.execute("""SELECT r.id,r.provider,r.path,r.native_offset FROM replies r
            LEFT JOIN transcript_finals f ON f.reply_id=r.id
            WHERE f.turn_id=? OR (f.reply_id IS NULL AND 'reply-'||r.id=?)""", (ident, ident)).fetchall()
        db.executemany("INSERT OR IGNORE INTO removed_replies VALUES(?,?,?)", [tuple(r)[1:] for r in reply_rows])
        db.executemany("DELETE FROM replies WHERE id=?", [(r[0],) for r in reply_rows])
        db.execute("DELETE FROM transcript_finals WHERE turn_id=?", (ident,))
        # Preserve the input boundary so even a late final cannot attach to the preceding turn.
        db.execute("UPDATE transcript_inputs SET turn_id=NULL,body=NULL WHERE turn_id=?", (ident,))
        db.execute("DELETE FROM transcript_deliveries WHERE turn_id=?", (ident,))
        db.execute("DELETE FROM transcript_turns WHERE id=?", (ident,))


@contextmanager
def room_db(room, *, create=False):
    with archive_path(room, create=create) as path:
        if path is None:
            yield None
            return
        if not path.exists():
            initialize(path)
        with closing(sqlite3.connect(path, timeout=10)) as db:
            db.row_factory = sqlite3.Row
            ensure_schema(db)
            with db:
                yield db


def timestamp(value):
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except (AttributeError, ValueError, OverflowError, OSError):
        return 0


def public_text(body):
    if not isinstance(body, str) or not body.strip():
        return None
    # Authentication prompts and shell input are never input sources. Also
    # suppress recognizable credentials accidentally pasted as a chat message.
    if re.search(r"(?i)(?:https?://\S*[?&](?:code|access_token)=|\bBearer\s+[\w.-]{16,}|\bsk-(?:ant-|proj-)?[\w-]{20,}|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:password|api[_ -]?key|access[_ -]?token)\s*[:=]\s*\S+)", body):
        return None
    return body


def codex_text(body):
    if isinstance(body, str) and re.match(
        r"\s*<(?:subagent_notification|environment_context|permissions instructions|skills_instructions|collaboration_mode)\b", body
    ):
        return None
    return public_text(body)


def json_user(provider, row):
    """Return an explicit public input and time, or None for tools and internal events."""
    stamp = timestamp(row.get("timestamp"))
    if provider == "codex":
        p = row.get("payload")
        if row.get("type") != "event_msg" or not isinstance(p, dict):
            return None
        if p.get("type") == "user_message":
            return codex_text(p.get("message")), stamp
        item = p.get("item")
        if p.get("type") != "item_completed" or not isinstance(item, dict) or item.get("type") != "UserMessage":
            return None
        parts = item.get("content", [])
        body = "\n".join(c["text"] for c in parts if isinstance(c, dict) and c.get("type") == "text"
                         and isinstance(c.get("text"), str))
        return codex_text(body), stamp
    message = row.get("message") or {}
    if row.get("type") != "user" or row.get("isSidechain") or message.get("role") != "user":
        return None
    body = message.get("content")
    if isinstance(body, list):
        if any(isinstance(c, dict) and c.get("type") == "tool_result" for c in body):
            return None
        body = "\n".join(c["text"] for c in body if isinstance(c, dict) and c.get("type") == "text"
                         and isinstance(c.get("text"), str))
    if row.get("isMeta") or row.get("isCompactSummary") or row.get("toolUseResult"):
        return None
    if row.get("promptSource") not in (None, "typed") or row.get("turnOrigin") not in (None, "human"):
        return None, stamp
    if isinstance(body, str) and re.match(r"\s*<(?:local-command|command-|system-reminder|task-notification|teammate-message|ide_|environment_context)", body):
        return None, stamp
    return public_text(body), stamp


def agy_user(step):
    parts = dict(byte_fields(step, {5, 19}))
    # CortexStepUserInput.user_response contains just the submitted text.
    body = next((v.decode() for _, v in byte_fields(parts.get(19, b""), {2})), None)
    created = next((v for _, v in byte_fields(parts.get(5, b""), {1})), b"")
    fields = {}
    pos = 0
    while pos < len(created):
        key, pos = varint(created, pos)
        if key not in (8, 16):
            break
        fields[key], pos = varint(created, pos)
    return public_text(body), fields.get(8, 0) * 1000 + fields.get(16, 0) // 1_000_000


def codex_identity(row):
    # Recent Codex versions publish the turn ID on completed events and
    # identify a final response_item using the same message ID as AgentMessage.
    # Use these links when available, including if a user steers an active turn.
    p = row.get("payload")
    if not isinstance(p, dict):
        return None
    task = p.get("turn_id")
    if row.get("type") == "event_msg":
        item = p.get("item") or {}
        if p.get("type") == "item_completed" and isinstance(item, dict):
            if item.get("type") == "UserMessage" and task:
                return "input", item.get("id"), task
            if item.get("type") == "AgentMessage" and item.get("phase") == "final_answer" and item.get("id") and task:
                return "completion", item["id"], task
        if p.get("type") == "task_complete" and task:
            return "final", None, task
        if p.get("type") == "user_message" and task:
            return "input", None, task
    if (row.get("type") == "response_item" and p.get("role") == "assistant"
            and p.get("phase") == "final_answer" and p.get("id")):
        return "final", p["id"], None
    return None


def register_input(db, room, provider, path, offset, body, created):
    source_key = (provider, path, offset)
    if db.execute("SELECT 1 FROM transcript_inputs WHERE provider=? AND path=? AND native_offset=?", source_key).fetchone():
        return
    turn_id = None
    rules = cutover()
    if rules and fingerprint("input", provider, path, offset) in rules[2]:
        body = None
    if body is not None:
        match = db.execute("""
            SELECT t.id FROM transcript_turns t JOIN transcript_deliveries d ON d.turn_id=t.id
            WHERE t.shared=1 AND d.provider=? AND d.body=? AND t.created_ms BETWEEN ? AND ?
              AND NOT EXISTS(SELECT 1 FROM transcript_inputs i WHERE i.turn_id=t.id AND i.provider=d.provider)
            ORDER BY t.created_ms,t.rowid LIMIT 1
        """, (provider, body, created - MATCH_WINDOW_MS, created)).fetchone()
        if rules and created < rules[0] and (match is None or (room,match[0]) not in rules[1]):
            body = None
        elif match:
            turn_id = match[0]
        else:
            ident = hashlib.sha256(f"{provider}\0{path}\0{offset}".encode()).hexdigest()
            turn_id = "native-" + ident
            db.execute("INSERT INTO transcript_turns(id,prompt,created_ms) VALUES(?,?,?)", (turn_id, body, created))
    db.execute("INSERT INTO transcript_inputs VALUES(?,?,?,?,?,?)", (*source_key, turn_id, body, created))


def index_source(db, room, provider, path, revision, floor=0):
    key = (provider, str(path))
    previous = db.execute("SELECT revision,cursor,inode FROM transcript_sources WHERE provider=? AND path=?", key).fetchone()
    if previous and previous[0] == revision:
        return
    stat = path.stat()
    cursor = previous[1] if previous and previous[2] == stat.st_ino else 0
    if provider == "agy":
        cursor = max(cursor, floor)
        with read_db(path) as native:
            for offset, step in native.execute("""
                SELECT idx,step_payload FROM steps WHERE step_type=14 AND step_format=0 AND idx>=? ORDER BY idx
            """, (cursor,)):
                body, stamp = agy_user(step)
                register_input(db, room, *key, offset, body, stamp)
                cursor = offset + 1
    else:
        if cursor > stat.st_size:
            cursor = 0
        with path.open("rb") as source:
            source.seek(cursor)
            for line in source:
                if not line.endswith(b"\n"):
                    break  # A partial line may finish between collector ticks.
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    row = None
                if isinstance(row, dict):
                    entry = json_user(provider, row)
                    if entry is not None:
                        body, stamp = entry
                        register_input(db, room, *key, cursor, body if cursor>=floor else None, stamp)
                    if provider == "codex":
                        identity = codex_identity(row)
                        if identity:
                            db.execute("INSERT OR IGNORE INTO transcript_codex_events VALUES(?,?,?,?,?)",
                                       (str(path), cursor, *identity))
                cursor += len(line)
    # Only public finals already selected by the provider adapter enter this
    # relation. A source without a recorded user remains an independent reply.
    # A modern Codex source explicitly identifies the native task behind a
    # final. Hold that final until its matching completion and input arrive.
    db.execute("""
        WITH candidates AS (
            SELECT r.id,r.native_offset,
                CASE WHEN e.native_offset IS NOT NULL AND EXISTS(
                    SELECT 1 FROM transcript_codex_events i WHERE i.path=r.path AND i.kind='input')
                  THEN 1 ELSE 0 END AS explicit,
                COALESCE(e.task,(SELECT c.task FROM transcript_codex_events c WHERE c.path=e.path
                      AND c.kind='completion' AND c.item=e.item LIMIT 1)) AS task
            FROM replies r LEFT JOIN transcript_codex_events e ON r.provider='codex' AND e.path=r.path
                AND e.native_offset=r.native_offset AND e.kind='final'
            WHERE r.provider=? AND r.path=?
        ), matches AS (
            SELECT id, (SELECT i.turn_id FROM transcript_inputs i
                WHERE i.provider=? AND i.path=? AND i.native_offset<candidates.native_offset
                  AND (explicit=0 OR EXISTS(SELECT 1 FROM transcript_codex_events u
                      WHERE u.path=i.path AND u.native_offset=i.native_offset AND u.task=candidates.task))
                ORDER BY i.native_offset DESC LIMIT 1) AS owner FROM candidates
        )
        INSERT OR REPLACE INTO transcript_finals(reply_id,turn_id)
        SELECT id,owner FROM matches WHERE owner IS NOT NULL
    """, (*key, *key))
    rules = cutover()
    if rules:
        # An older source can later be re-bound to a different room. A missing
        # or erased author must never cause its final to reappear as an orphan.
        for reply_id, offset, owner, nearest in db.execute("""
            SELECT r.id,r.native_offset,f.turn_id,
                (SELECT i.turn_id FROM transcript_inputs i WHERE i.provider=r.provider AND i.path=r.path
                 AND i.native_offset<r.native_offset ORDER BY i.native_offset DESC LIMIT 1)
            FROM replies r LEFT JOIN transcript_finals f ON f.reply_id=r.id WHERE r.provider=? AND r.path=?
        """, key).fetchall():
            if fingerprint("reply", *key, offset) in rules[2] or (owner is None and nearest is None):
                db.execute("INSERT OR IGNORE INTO removed_replies VALUES(?,?,?)", (*key, offset))
                db.execute("DELETE FROM transcript_finals WHERE reply_id=?", (reply_id,))
                db.execute("DELETE FROM replies WHERE id=?", (reply_id,))
    db.execute("INSERT OR REPLACE INTO transcript_sources VALUES(?,?,?,?,?)", (*key, revision, cursor, stat.st_ino))


def record_prompt(room, text, deliveries, *, started_at=None):
    bodies = {p: b for p, b in deliveries.items() if p in PROVIDERS and public_text(b)}
    if not public_text(text) or not bodies:
        return None
    turn = uuid.uuid4().hex
    created = int((time.time() if started_at is None else started_at) * 1000)
    with room_db(room, create=True) as db:
        if db is None:
            return None
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT INTO transcript_turns(id,prompt,created_ms,shared,state) VALUES(?,?,?,1,'waiting')",
                   (turn, text, created))
        for provider, body in bodies.items():
            db.execute("INSERT INTO transcript_deliveries VALUES(?,?,?)", (turn, provider, body))
            # The collector can observe the first pane while another pane is
            # still receiving this broadcast. Promote the already verified turn.
            early = db.execute("""
                SELECT t.id FROM transcript_inputs i JOIN transcript_turns t ON i.turn_id=t.id
                WHERE t.shared=0 AND i.provider=? AND i.body=? AND i.created_ms BETWEEN ? AND ?
                ORDER BY i.created_ms,i.native_offset LIMIT 1
            """, (provider, body, created, created + MATCH_WINDOW_MS)).fetchone()
            if early:
                db.execute("UPDATE transcript_inputs SET turn_id=? WHERE turn_id=?", (turn, early[0]))
                db.execute("UPDATE transcript_finals SET turn_id=? WHERE turn_id=?", (turn, early[0]))
                db.execute("DELETE FROM transcript_turns WHERE id=?", (early[0],))
    return turn


def synthesis_data(db, row):
    targets = [r[0] for r in db.execute("SELECT provider FROM transcript_deliveries WHERE turn_id=? ORDER BY rowid", (row["id"],))]
    replies = dict(db.execute("""
        SELECT r.provider,r.body FROM transcript_finals f JOIN replies r ON f.reply_id=r.id
        WHERE f.turn_id=? ORDER BY r.native_offset
    """, (row["id"],)))
    return {"id": row["id"], "prompt": row["prompt"], "targets": targets, "replies": replies,
            "state": row["state"], "body": row["synthesis"], "error": row["error"]}


def latest_synthesis(room):
    with room_db(room) as db:
        if db is not None:
            row = db.execute("SELECT * FROM transcript_turns WHERE shared=1 ORDER BY created_ms DESC,rowid DESC LIMIT 1").fetchone()
            if row is not None:
                return synthesis_data(db, row)


def claim_synthesis(room):
    with room_db(room) as db:
        if db is None:
            return None
        db.execute("BEGIN IMMEDIATE")
        now = time.time()
        db.execute("""UPDATE transcript_turns SET state='error',error='Synthesis was interrupted.',claim=NULL,expires=NULL
                      WHERE state='running' AND expires<=?""", (now,))
        row = db.execute("""
            SELECT t.* FROM transcript_turns t WHERE shared=1 AND state='waiting'
            AND NOT EXISTS (SELECT 1 FROM transcript_deliveries d WHERE d.turn_id=t.id AND NOT EXISTS(
                SELECT 1 FROM transcript_finals f JOIN replies r ON f.reply_id=r.id
                WHERE f.turn_id=t.id AND r.provider=d.provider))
            ORDER BY t.created_ms,t.rowid LIMIT 1
        """).fetchone()
        if row is None:
            return None
        token = uuid.uuid4().hex
        db.execute("UPDATE transcript_turns SET state='running',claim=?,expires=? WHERE id=?", (token, now+180, row["id"]))
        return {**synthesis_data(db, row), "state": "running", "claim": token}


def finish_synthesis(room, turn_id, *, claim, body=None, error=None):
    if not (isinstance(body, str) and body.strip()) and not (isinstance(error, str) and error.strip()):
        raise ValueError("Synthesis requires a result or an error.")
    with room_db(room) as db:
        if db is None:
            return False
        updated = db.execute("""
            UPDATE transcript_turns SET state=?,synthesis=?,error=?,claim=NULL,expires=NULL
            WHERE id=? AND state='running' AND claim=? AND expires>?
        """, ("error" if error else "complete", None if error else body, error, turn_id, claim, time.time()))
        return updated.rowcount == 1
