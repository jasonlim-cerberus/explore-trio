"""Private archive receiver. The workspace socket accepts writes and returns a fixed acknowledgement."""

from contextlib import closing, contextmanager
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import socket
import sqlite3
import stat
import struct
import time

OWNER = "trio-archive"
WORKSPACE = "trio-access"
DATABASE = Path("/var/lib/trio-archive/transcripts.sqlite3")
CUTOFF = Path("/etc/trio-archive-cutover.json")
SOCKET = "/run/trio-archive-ingest.sock"
DELETED = Path("/home/trio-access/.trio/deleted-sessions")
MAX_FRAME = 32 * 1024 * 1024
ROOM = re.compile(r"shared|room-[0-9a-f]{32}|trio-[0-9a-f]{10}|previous-[0-9]{8}-[0-9]{4}")
TURN = re.compile(r"[0-9a-f]{32}|native-[0-9a-f]{64}")
DIGEST = re.compile(r"[0-9a-f]{64}")
ROLES = ("claude", "codex", "agy")
STATES = ("waiting","running","error","complete","historical")


def owner_only():
    if pwd.getpwuid(os.geteuid()).pw_name != OWNER:
        raise PermissionError("Owner archive access required.")


def fingerprint(kind, provider, path, offset):
    return hashlib.sha256(json.dumps([kind,provider,path,offset],separators=(",",":")).encode()).hexdigest()


@lru_cache(maxsize=1)
def cutover():
    if pwd.getpwuid(os.geteuid()).pw_name not in (OWNER, WORKSPACE):
        return None
    try:
        with CUTOFF.open() as stream:
            info = os.fstat(stream.fileno())
            if info.st_uid != 0 or info.st_mode & 0o022 or not stat.S_ISREG(info.st_mode):
                raise PermissionError("The archive cutover must be controlled by root.")
            config = json.load(stream)
    except FileNotFoundError:
        raise PermissionError("Archive cutover is not initialized.")
    if not isinstance(config, dict) or type(config.get("start")) is not int or config["start"] <= 0:
        raise ValueError("Invalid archive cutover.")
    kept = config.get("kept")
    denied = config.get("denied")
    if (not isinstance(kept,list) or not isinstance(denied,list) or
        any(not isinstance(pair,list) or len(pair)!=2 or not ROOM.fullmatch(pair[0]) or not TURN.fullmatch(pair[1]) for pair in kept)
            or any(not isinstance(v,str) or not DIGEST.fullmatch(v) for v in denied)):
        raise ValueError("Invalid archive cutover.")
    return config["start"], frozenset(tuple(p) for p in kept), frozenset(denied)


def initialize(db):
    db.executescript("""
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS sessions(room TEXT PRIMARY KEY,label TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS deleted_rooms(room TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS turns(room TEXT,id TEXT,created_ms INTEGER,state TEXT,prompt TEXT NOT NULL,
            PRIMARY KEY(room,id));
        CREATE TABLE IF NOT EXISTS messages(room TEXT,id TEXT,role TEXT,sequence INTEGER,body TEXT NOT NULL,
            PRIMARY KEY(room,id,role,sequence));
        CREATE TABLE IF NOT EXISTS provenance(room TEXT,digest TEXT,PRIMARY KEY(room,digest));
        CREATE TABLE IF NOT EXISTS removed_events(digest TEXT PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS timeline ON turns(room,created_ms,id);
    """)


def room_markers(directory=DELETED):
    # The shared UID controls its marker directory. Do not follow its symlinks.
    fd = os.open("/", os.O_DIRECTORY | os.O_RDONLY)
    try:
        components = Path(directory).parts[1:]
        for index, component in enumerate(components):
            mode = os.O_RDONLY if index == len(components)-1 else os.O_PATH
            child = os.open(component, mode | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        marked = set()
        for name in os.listdir(fd):
            if not ROOM.fullmatch(name):
                continue
            try:
                if stat.S_ISREG(os.stat(name, dir_fd=fd,follow_symlinks=False).st_mode):
                    marked.add(name)
            except FileNotFoundError:
                continue
        return marked
    finally:
        os.close(fd)


def reconcile(db, marked):
    db.executemany("INSERT OR IGNORE INTO deleted_rooms VALUES(?)", ((r,) for r in marked))
    db.execute("""INSERT OR IGNORE INTO removed_events SELECT digest FROM provenance
                  WHERE room IN (SELECT room FROM deleted_rooms)""")
    for table in ("messages","turns","sessions","provenance"):
        db.execute("DELETE FROM " + table + " WHERE room IN (SELECT room FROM deleted_rooms)")


def valid_text(value, limit):
    return isinstance(value,str) and 0<len(value)<=limit and "\x00" not in value


def receive(db, data, rules):
    if not isinstance(data,dict) or not isinstance(data.get("type"),str):
        raise ValueError("Invalid event.")
    if data["type"]=="refresh" and len(data)==1:
        return
    if data["type"]!="turn":
        raise ValueError("Invalid event.")
    room, ident, label = data.get("room"),data.get("id"),data.get("label")
    stamp, state, prompt = data.get("created_ms"),data.get("state"),data.get("prompt")
    if (not isinstance(room,str) or not ROOM.fullmatch(room) or not isinstance(ident,str) or not TURN.fullmatch(ident)
            or not valid_text(label,80) or not all(c.isprintable() for c in label)
            or type(stamp) is not int or not 0<stamp<2**63 or state not in STATES or not valid_text(prompt,MAX_FRAME)):
        raise ValueError("Invalid turn.")
    inputs, replies, synthesis = data.get("inputs"),data.get("replies"),data.get("synthesis")
    if (not isinstance(inputs,list) or len(inputs)>10000
            or any(not isinstance(v,str) or not DIGEST.fullmatch(v) for v in inputs)
            or not isinstance(replies,list) or len(replies)>10000
            or (synthesis is not None and not valid_text(synthesis,MAX_FRAME))):
        raise ValueError("Invalid messages.")
    messages = []
    keys = set(inputs)
    for reply in replies:
        if not isinstance(reply,list) or len(reply)!=4:
            raise ValueError("Invalid reply.")
        provider, sequence, fingerprint_id, body = reply
        if (provider not in ROLES or type(sequence) is not int or not 0<=sequence<2**63
                or not isinstance(fingerprint_id,str) or not DIGEST.fullmatch(fingerprint_id)
                or not valid_text(body, MAX_FRAME)):
            raise ValueError("Invalid reply.")
        keys.add(fingerprint_id)
        messages.append((room,ident,provider,sequence,body))
    start, kept, denied = rules
    if ((stamp<start and (room,ident) not in kept) or keys & denied
            or db.execute("SELECT 1 FROM deleted_rooms WHERE room=?", (room,)).fetchone()):
        return
    if any(db.execute("SELECT 1 FROM removed_events WHERE digest=?",(key,)).fetchone() for key in keys):
        return
    old = db.execute("SELECT created_ms,prompt,state FROM turns WHERE room=? AND id=?", (room,ident)).fetchone()
    if old and (old[0]!=stamp or old[1]!=prompt):
        return
    db.execute("""INSERT INTO sessions VALUES(?,?) ON CONFLICT(room) DO UPDATE SET label=excluded.label""", (room,label))
    db.executemany("INSERT OR IGNORE INTO provenance VALUES(?,?)", ((room,key) for key in keys))
    if old and old[2] in ("complete","error"):
        # A verified native source can finish late. Append new answers and
        # public text extensions without allowing replacement of stored text.
        db.executemany("""INSERT INTO messages VALUES(?,?,?,?,?) ON CONFLICT(room,id,role,sequence)
                          DO UPDATE SET body=excluded.body WHERE length(excluded.body)>length(messages.body)
                          AND substr(excluded.body,1,length(messages.body))=messages.body""",messages)
        return
    db.execute("""INSERT INTO turns VALUES(?,?,?,?,?) ON CONFLICT(room,id) DO UPDATE SET state=excluded.state""",
               (room,ident,stamp,state,prompt))
    db.execute("INSERT OR IGNORE INTO messages VALUES(?,?,'user',0,?)", (room,ident,prompt))
    db.executemany("""INSERT INTO messages VALUES(?,?,?,?,?) ON CONFLICT(room,id,role,sequence)
                      DO UPDATE SET body=excluded.body WHERE messages.body<>excluded.body""",messages)
    if synthesis:
        db.execute("INSERT OR IGNORE INTO messages VALUES(?,?,'synthesis',0,?)", (room,ident,synthesis))


def exact(conn, size, deadline):
    result=bytearray()
    while len(result)<size:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Incomplete frame.")
        conn.settimeout(min(3,remaining))
        part=conn.recv(min(65536,size-len(result)))
        if not part:
            raise ValueError("Incomplete frame.")
        result.extend(part)
    return result


def serve():
    owner_only()
    if int(os.environ.get("LISTEN_PID",0))!=os.getpid() or os.environ.get("LISTEN_FDS")!="1":
        raise RuntimeError("A systemd ingest socket is required.")
    os.umask(0o077)
    rules=cutover()
    shared_uid=pwd.getpwnam(WORKSPACE).pw_uid
    with socket.socket(fileno=3) as listener, closing(sqlite3.connect(DATABASE,timeout=5)) as db:
        initialize(db)
        while True:
            conn,_=listener.accept()
            with conn:
                conn.settimeout(3)
                try:
                    _,uid,_=struct.unpack("3i",conn.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
                    if uid!=shared_uid:
                        continue
                    deadline=time.monotonic()+8
                    size=struct.unpack("!I",exact(conn,4,deadline))[0]
                    if not 0<size<=MAX_FRAME:
                        continue
                    data=json.loads(exact(conn,size,deadline))
                    with db:
                        reconcile(db,room_markers())
                        receive(db,data,rules)
                    conn.sendall(b"OK\n")
                except (ValueError,TypeError,RecursionError,UnicodeError,sqlite3.Error,OSError):
                    # Never return or log event data or details from the private DB.
                    continue


def private_catalog():
    owner_only()
    with closing(sqlite3.connect(DATABASE.as_uri()+"?mode=ro",uri=True)) as db:
        marked=room_markers()
        return {room:{"id":room,"label":label,"live":False} for room,label in
                db.execute("SELECT room,label FROM sessions ORDER BY label,room") if room not in marked}


@contextmanager
def private_room_db(room):
    owner_only()
    if room in room_markers():
        yield None
        return
    with closing(sqlite3.connect(DATABASE.as_uri()+"?mode=ro",uri=True)) as db:
        db.row_factory=sqlite3.Row
        # These connection-local views let the existing paginated queries operate
        # on one session. The room identifier is always passed as a SQL parameter.
        db.execute("CREATE TEMP TABLE selected(room TEXT PRIMARY KEY)")
        db.execute("INSERT INTO selected VALUES(?)",(room,))
        db.execute("""CREATE TEMP VIEW transcript_index AS SELECT id,prompt,created_ms,state FROM main.turns
                      WHERE room=(SELECT room FROM selected)""")
        db.execute("""CREATE TEMP VIEW transcript_messages AS SELECT id AS turn_id,role,sequence,body FROM main.messages
                      WHERE room=(SELECT room FROM selected)""")
        yield db


if __name__=="__main__":
    serve()
