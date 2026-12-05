"""Archive completed public provider replies in the Trio room that observed them."""

from contextlib import closing, contextmanager
import fcntl
import hashlib
import os
from pathlib import Path
import re
import sqlite3
import tempfile

from trio_answers import STORAGE_ERRORS, read_entries

BATCH = 32


def check_provider(provider):
    if provider not in ("claude", "codex", "agy"):
        raise ValueError("Unknown reply provider.")


@contextmanager
def archive_path(room, *, create=False, deleting=False):
    if not isinstance(room, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}", room):
        raise ValueError("Invalid session ID.")
    state = Path.home() / ".trio"
    deleted = state / "deleted-sessions" / room
    directory = state / "reply-history"
    if create:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    except FileNotFoundError:
        yield None
        return
    try:
        # Readers and writers may run together. Only removal needs exclusive
        # access so it cannot unlink a database underneath an active connection.
        fcntl.flock(fd, fcntl.LOCK_EX if deleting else fcntl.LOCK_SH)
        path = directory / (room + ".sqlite3")
        if not deleting and deleted.exists():
            yield None
        elif create or deleting or path.is_file():
            yield path
        else:
            yield None
    finally:
        os.close(fd)


def revision(path, provider):
    try:
        stat = path.stat()
    except FileNotFoundError:
        return ""
    marks = [stat.st_ino, stat.st_size, stat.st_mtime_ns]
    if provider == "agy":
        try:
            wal = Path(str(path) + "-wal").stat()
            marks.extend((wal.st_ino, wal.st_size, wal.st_mtime_ns))
        except FileNotFoundError:
            pass
    return ":".join(map(str, marks))


def initialize(archive):
    # Publish a complete schema atomically. A simultaneous first reader sees
    # either no file or a usable database, even if a writer is interrupted.
    fd, pending = tempfile.mkstemp(dir=archive.parent)
    os.close(fd)
    try:
        with closing(sqlite3.connect(pending)) as db:
            db.executescript("""
                CREATE TABLE sources(
                    provider TEXT, path TEXT, revision TEXT, last_offset INTEGER,
                    PRIMARY KEY(provider, path));
                CREATE TABLE replies(
                    id INTEGER PRIMARY KEY, provider TEXT, path TEXT,
                    native_offset INTEGER, body TEXT NOT NULL, UNIQUE(provider, path, native_offset));
                CREATE INDEX pages ON replies(provider, id);
            """)
        try:
            os.link(pending, archive)
        except FileExistsError:
            pass
    finally:
        os.unlink(pending)


def source_digest(provider, path):
    return hashlib.sha256((provider + "\0" + str(path)).encode()).hexdigest()


def retired_floor(archive, provider, path):
    ledger = archive.parent.parent / "retired-sources.sqlite3"
    if not ledger.is_file():
        return 0
    with closing(sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True)) as db:
        row = db.execute("SELECT floor FROM sources WHERE digest=?", (source_digest(provider,path),)).fetchone()
        return row[0] if row else 0


def retire_sources(archive):
    if not archive.exists():
        return
    with closing(sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True)) as source:
        indexed = source.execute("SELECT 1 FROM sqlite_master WHERE name='transcript_sources'").fetchone()
        if indexed:
            rows = source.execute("""
                SELECT s.provider,s.path,max(COALESCE(s.last_offset+1,0),COALESCE(i.cursor,0))
                FROM sources s LEFT JOIN transcript_sources i USING(provider,path)
            """).fetchall()
        else:
            rows = source.execute("SELECT provider,path,COALESCE(last_offset+1,0) FROM sources").fetchall()
    if rows:
        ledger = archive.parent.parent / "retired-sources.sqlite3"
        fd = os.open(ledger,os.O_CREAT|os.O_WRONLY,0o600)
        os.close(fd)
        with closing(sqlite3.connect(ledger)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS sources(digest TEXT PRIMARY KEY,floor INTEGER NOT NULL)")
            db.executemany("""INSERT INTO sources VALUES(?,?) ON CONFLICT(digest)
                              DO UPDATE SET floor=max(floor,excluded.floor)""",
                           ((source_digest(p,path),floor) for p,path,floor in rows))


def sync_source(room, provider, path):
    """Register a conversation_path verified for this pane, then import new final replies."""
    from trio_transcripts import ensure_schema, index_source
    check_provider(provider)
    source = Path(path).resolve()
    with archive_path(room, create=True) as archive:
        if archive is None:
            return
        if not archive.exists():
            initialize(archive)
        with closing(sqlite3.connect(archive, isolation_level=None)) as db:
            ensure_schema(db)
            key = (provider, str(source))
            row_sql = "SELECT revision, last_offset FROM sources WHERE provider=? AND path=?"
            previous = db.execute(row_sql, key).fetchone()
            current = revision(source, provider)
            if previous is None:
                # Keep the binding even if this thread has not written its first turn.
                db.execute("INSERT OR IGNORE INTO sources(provider, path) VALUES (?,?)", key)
            if not current:
                return
            if previous and current == previous[0]:
                indexed = db.execute("SELECT revision FROM transcript_sources WHERE provider=? AND path=?", key).fetchone()
                if indexed and indexed[0] == current:
                    return
            floor = retired_floor(archive, provider, source)
            with db:
                db.execute("BEGIN IMMEDIATE")
                # A different connection may have finished this import while we waited.
                known_revision, last = db.execute(row_sql, key).fetchone()
                current = revision(source, provider)
                if not current:
                    return
                if current == known_revision:
                    index_source(db, room, provider, source, current, floor)
                    return
                db.execute("CREATE TEMP TABLE incoming(native_offset INTEGER PRIMARY KEY, body TEXT)")
                before = None
                while True:
                    batch = read_entries(provider, source, before, BATCH)
                    if not batch:
                        break
                    # Include the boundary reply. Providers can finish writing
                    # several public content blocks at the same native offset.
                    db.executemany("INSERT INTO incoming VALUES (?,?)",
                                   ((offset, body) for offset, body in batch if offset >= floor and (last is None or offset >= last)))
                    before = batch[-1][0]
                    if len(batch) < BATCH or (last is not None and before <= last):
                        break
                # The native iterators scan newest first. Assign permanent room
                # reply IDs oldest first without retaining an unbounded Python list.
                db.execute("""
                    INSERT INTO replies (provider, path, native_offset, body)
                    SELECT ?, ?, native_offset, body FROM incoming i
                    WHERE NOT EXISTS (SELECT 1 FROM removed_replies d
                        WHERE d.provider=? AND d.path=? AND d.native_offset=i.native_offset)
                    ORDER BY native_offset
                    ON CONFLICT(provider, path, native_offset) DO UPDATE SET body=excluded.body
                    WHERE body <> excluded.body
                """, (*key, *key))
                db.execute("""
                    UPDATE sources SET revision=?, last_offset=COALESCE((SELECT max(native_offset) FROM incoming), last_offset)
                    WHERE provider=? AND path=?
                """, (current, *key))
                index_source(db, room, provider, source, current, floor)


def sync_known(room, provider):
    """Catch up previously bound threads, including final writes after a room switched threads."""
    check_provider(provider)
    with archive_path(room) as archive:
        if archive is None:
            return
        with closing(sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True)) as db:
            paths = [row[0] for row in db.execute("SELECT path FROM sources WHERE provider=? ORDER BY rowid", (provider,))]
    for path in paths:
        try:
            sync_source(room, provider, path)
        except STORAGE_ERRORS:
            # A missing/locked old provider file must not hide already archived replies.
            continue


def read_page(room, provider, before=None, limit=6):
    """Return complete replies oldest first within a page, paginating backwards."""
    check_provider(provider)
    empty = {"replies": [], "more": False}
    scope = hashlib.blake2s(f"{room}/{provider}".encode(), digest_size=12).hexdigest()
    boundary = None
    if before is not None:
        if not isinstance(before, str):
            return empty
        match = re.fullmatch(scope + r":([1-9][0-9]{0,18})", before)
        if not match or int(match[1]) > 2**63 - 1:
            return empty
        boundary = int(match[1])
    limit = max(1, min(limit, 32))
    sync_known(room, provider)
    with archive_path(room) as archive:
        if archive is None:
            return empty
        with closing(sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True)) as db:
            rows = db.execute("""
                SELECT id, body FROM replies WHERE provider=? AND (? IS NULL OR id < ?)
                ORDER BY id DESC LIMIT ?
            """, (provider, boundary, boundary, limit + 1)).fetchall()
    return {"replies": [{"id": f"{scope}:{row_id}", "text": body} for row_id, body in reversed(rows[:limit])],
            "more": len(rows) > limit}


def forget_room(room):
    """Remove the local archive after the web service has marked the room deleted."""
    with archive_path(room, deleting=True) as archive:
        if archive is not None:
            retire_sources(archive)
            for suffix in ("-journal", "-wal", "-shm", ""):
                Path(str(archive) + suffix).unlink(missing_ok=True)
