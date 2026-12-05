"""Authenticated cockpit-stream endpoint for browsing the room transcript archives."""

import json
import sqlite3
import sys

import trio_modal_jobs
from trio_readiness import note_quote
from trio_private_archive import ROLES as PROVIDERS, owner_only, private_catalog, private_room_db

PAGE = 20
ROLES = ("user", *PROVIDERS, "synthesis")


def search_room(room, text, role, before, connect=private_room_db):
    with connect(room) as db:
        if db is None:
            return []
        # Fetch one extra row in each room, then merge by a stable global cursor.
        rows = db.execute("""
            SELECT t.id,t.created_ms,t.state,substr(t.prompt,1,180) AS prompt
            FROM transcript_index t
            WHERE (? IS NULL OR (t.created_ms,?,t.id)<(?,?,?))
              AND EXISTS(SELECT 1 FROM transcript_messages m WHERE m.turn_id=t.id
                  AND (?='' OR m.role=?) AND instr(lower(m.body),lower(?))>0)
            ORDER BY t.created_ms DESC,t.id DESC LIMIT ?
        """, (before[0], room, *before, role, role, text, PAGE+1)).fetchall()
        result = []
        for row in rows:
            roles = [r[0] for r in db.execute("SELECT DISTINCT role FROM transcript_messages WHERE turn_id=?", (row["id"],))]
            match = db.execute("""
                SELECT role,substr(body,max(1,instr(lower(body),lower(?))-48),220) AS excerpt
                FROM transcript_messages WHERE turn_id=? AND (?='' OR role=?) AND instr(lower(body),lower(?))>0
                ORDER BY CASE role WHEN 'user' THEN 0 ELSE 1 END,sequence LIMIT 1
            """, (text, row["id"], role, role, text)).fetchone()
            if match is not None:
                result.append({**dict(row), "room": room, "roles": roles, "match": dict(match)})
        return result


def read_turn(room, turn_id, connect=private_room_db):
    if not isinstance(turn_id, str) or len(turn_id) > 90:
        raise ValueError("Invalid turn.")
    with connect(room) as db:
        if db is not None:
            row = db.execute("SELECT id,created_ms,state FROM transcript_index WHERE id=?", (turn_id,)).fetchone()
            if row is not None:
                messages = db.execute("""
                    SELECT role,body FROM transcript_messages WHERE turn_id=?
                    ORDER BY CASE role WHEN 'user' THEN 0 WHEN 'synthesis' THEN 2 ELSE 1 END,sequence
                """, (turn_id,))
                return {**dict(row), "room": room, "messages": [dict(m) for m in messages]}
    raise ValueError("This turn is unavailable.")


def handle(request, catalog, *, connect=private_room_db):
    action = request.get("type")
    if action == "rooms":
        return {"sessions": list(catalog.values())}
    room = request.get("room", "")
    if not isinstance(room, str) or (room and room not in catalog):
        raise ValueError("This session is unavailable.")
    if action == "turn" and room:
        return {"turn": read_turn(room, request.get("turn"), connect)}
    if action != "search":
        raise ValueError("Unknown transcript request.")
    text, role = request.get("text", ""), request.get("role", "")
    if not isinstance(text, str) or len(text)>300 or role not in ("", *ROLES):
        raise ValueError("Enter a search of up to 300 characters and select a role.")
    cursor = request.get("before")
    if cursor is not None and (not isinstance(cursor, list) or len(cursor) != 3
                               or type(cursor[0]) is not int or not 0<=cursor[0]<2**63
                               or not all(isinstance(v,str) and len(v)<=90 for v in cursor[1:])):
        raise ValueError("Invalid page.")
    matches = []
    for key in ([room] if room else catalog):
        matches.extend(search_room(key, text.strip(), role, cursor or [None, "", ""], connect))
    order = lambda row: (row["created_ms"], row["room"], row["id"])
    matches.sort(key=order, reverse=True)
    return {"turns": matches[:PAGE], "before": order(matches[PAGE-1]) if len(matches)>PAGE else None}


def main():
    try:
        owner_only()
    except PermissionError:
        raise SystemExit("Owner archive access required.")
    while True:
        line = sys.stdin.buffer.readline(32769)
        if not line or len(line)>32768:
            break
        request_id = request = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("Invalid transcript request.")
            request_id = request.get("requestId")
            if type(request_id) is not int or not 0<request_id<2**53:
                raise ValueError("Invalid transcript request.")
            if request.get("type") in ("modal-quote", "modal-approve", "modal-list"):
                response = trio_modal_jobs.handle(request)
                if request["type"] == "modal-quote" and "connected" not in response:
                    response["connected"] = trio_modal_jobs.connection_status()
            else:
                response = handle(request, private_catalog())
        except trio_modal_jobs.JobError as exc:
            response = {"error": str(exc)}
        except (ValueError, UnicodeError):
            response = {"error": "The session, turn or search is unavailable."}
        except (sqlite3.Error, OSError):
            response = {"error": "Could not read the transcript. Please retry."}
        if type(request_id) is int and isinstance(request, dict) and request.get("type") == "modal-quote":
            try:
                note_quote(request.get("spec"), response)
            except (sqlite3.Error, OSError):
                pass  # A status publication failure must not swallow the actual broker response.
        print(json.dumps({**response, "requestId": request_id}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
