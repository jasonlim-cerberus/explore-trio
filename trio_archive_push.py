"""Send verified workspace turns to the owner archive and retire acknowledged old working state."""

from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import sys
import time

from trio_private_archive import MAX_FRAME, ROOM, SOCKET, cutover, fingerprint
from trio_room_history import archive_path
from trio_transcripts import remove_turns, room_db

BATCH = 48


def source_rooms():
    state = Path.home()/".trio"
    catalog = state/"web-sessions.sqlite"
    rooms = {}
    if catalog.is_file():
        with closing(sqlite3.connect(catalog.as_uri()+"?mode=ro",uri=True)) as db:
            rooms.update((room,label) for room,label in db.execute("SELECT id,label FROM sessions") if ROOM.fullmatch(room))
    for path in (state/"reply-history").glob("*.sqlite3"):
        if ROOM.fullmatch(path.stem):
            rooms.setdefault(path.stem, path.stem)
    return {room:label for room,label in rooms.items() if not (state/"deleted-sessions"/room).exists()}


def manifest():
    # This is a read-only inventory of existing survivors and erased offsets.
    # Never rediscover a native path or re-index a source during cutover.
    result={"start":int(time.time()*1000),"kept":[],"denied":[]}
    for room in source_rooms():
        with archive_path(room) as path:
            if path is None:
                continue
            with closing(sqlite3.connect(path.as_uri()+"?mode=ro",uri=True)) as db:
                result["kept"].extend([room,row[0]] for row in db.execute("SELECT id FROM transcript_turns"))
                for kind,sql in (("input","SELECT provider,path,native_offset FROM transcript_inputs WHERE turn_id IS NULL"),
                                 ("reply","SELECT provider,path,native_offset FROM removed_replies")):
                    result["denied"].extend(fingerprint(kind,*row) for row in db.execute(sql))
    result["denied"]=sorted(set(result["denied"]))
    return result


def snapshot(db,room,ident,label):
    row=db.execute("SELECT id,prompt,created_ms,state,synthesis FROM transcript_turns WHERE id=?", (ident,)).fetchone()
    if row is None:
        return None
    inputs=[fingerprint("input",*r) for r in db.execute("""
        SELECT provider,path,native_offset FROM transcript_inputs WHERE turn_id=? ORDER BY provider,path,native_offset
    """,(ident,))]
    replies=[]
    for seq,provider,path,offset,body in db.execute("""
        SELECT r.id,r.provider,r.path,r.native_offset,r.body FROM replies r JOIN transcript_finals f
        ON r.id=f.reply_id WHERE f.turn_id=? ORDER BY r.id
    """,(ident,)):
        replies.append([provider,seq,fingerprint("reply",provider,path,offset),body])
    return {"type":"turn","room":room,"id":row[0],"label":label,"prompt":row[1],
            "created_ms":row[2],"state":row[3],"synthesis":row[4],"inputs":inputs,"replies":replies}


def encoded(data):
    return json.dumps(data,ensure_ascii=False,separators=(",",":")).encode()


def deliver(payload):
    if len(payload)>MAX_FRAME:
        raise ValueError("Turn exceeds the receiver's frame limit.")
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as conn:
        conn.settimeout(8)
        conn.connect(SOCKET)
        conn.sendall(struct.pack("!I",len(payload)))
        conn.sendall(payload)
        with conn.makefile("rb") as reply:
            if reply.readline(4)!=b"OK\n":
                raise OSError("Archive did not acknowledge delivery.")


def retirable(db,ident):
    row=db.execute("SELECT shared,state FROM transcript_turns WHERE id=?", (ident,)).fetchone()
    if not row:
        return False
    if row[0]:
        if row[1] not in ("complete","error"):
            return False
        latest=db.execute("SELECT id FROM transcript_turns WHERE shared=1 ORDER BY created_ms DESC,rowid DESC LIMIT 1").fetchone()
        return latest[0]!=ident
    # A direct native prompt may still receive extensions to its final. Retire
    # only after its final and the next real input in the same bound source.
    return bool(db.execute("""
        SELECT EXISTS(SELECT 1 FROM transcript_finals WHERE turn_id=?) AND EXISTS(
            SELECT 1 FROM transcript_inputs i JOIN transcript_inputs n ON n.provider=i.provider
                AND n.path=i.path AND n.native_offset>i.native_offset WHERE i.turn_id=?)
    """, (ident,ident)).fetchone()[0])


def flush_room(room,label,submit=deliver,remaining=BATCH,failures=None):
    with room_db(room) as db:
        if db is None:
            return 0
        db.execute("CREATE TABLE IF NOT EXISTS archive_receipts(id TEXT PRIMARY KEY,digest BLOB NOT NULL)")
        ids=[r[0] for r in db.execute("SELECT id FROM transcript_turns ORDER BY created_ms,rowid")]
    sent=0
    for ident in ids:
        with room_db(room) as db:
            if db is None:
                break
            event=snapshot(db,room,ident,label)
            if event is None:
                continue
            payload=encoded(event)
            digest=hashlib.sha256(b"v2"+payload).digest()
            receipt=db.execute("SELECT digest FROM archive_receipts WHERE id=?", (ident,)).fetchone()
            acknowledged=receipt is not None and receipt[0]==digest
            if acknowledged and not retirable(db,ident):
                continue
        if not acknowledged:
            if sent>=remaining:
                break
            sent+=1
            try:
                submit(payload)
            except (ValueError,OSError):
                if failures is None:
                    raise
                failures.append(ident)
                continue
        with room_db(room) as db:
            if db is None:
                break
            db.execute("BEGIN IMMEDIATE")
            current=snapshot(db,room,ident,label)
            if current is None or hashlib.sha256(b"v2"+encoded(current)).digest()!=digest:
                continue  # The working turn changed in flight. Retry the new revision.
            db.execute("INSERT OR REPLACE INTO archive_receipts VALUES(?,?)",(ident,digest))
            if retirable(db,ident):
                remove_turns(db,[ident])
                db.execute("DELETE FROM archive_receipts WHERE id=?",(ident,))
    return sent


def flush():
    cutover()
    state=Path.home()/".trio"
    with (state/"archive-push.lock").open("a") as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            return
        deliver(encoded({"type":"refresh"}))
        remaining=BATCH
        failures=[]
        for room,label in source_rooms().items():
            remaining-=flush_room(room,label,remaining=remaining,failures=failures)
            if remaining<=0:
                break
        if failures:
            raise OSError("Some transfers are pending.")


if __name__=="__main__":
    if sys.argv[1:]==["--manifest"]:
        print(json.dumps(manifest(),separators=(",",":")))
    elif sys.argv[1:]==["--once"]:
        try:
            flush()
        except (OSError,sqlite3.Error,ValueError,RuntimeError):
            raise SystemExit("Owner archive transfer is pending. Unacknowledged work was retained.")
    else:
        raise SystemExit("Use --manifest or --once.")
