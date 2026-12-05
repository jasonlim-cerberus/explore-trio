#!/usr/bin/python3 -I
"""Private Google identity directory behind the origin's mutual-TLS gateway."""
import argparse
from contextlib import closing
import hashlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import sys
import time

DATABASE = Path("/var/lib/trio-identity/directory.sqlite3")
MEMBER_TTL = 7 * 86400
OWNER_TTL = 86400


class Denied(ValueError):
    pass


def connect(path):
    db = sqlite3.connect(path, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript("""
      CREATE TABLE IF NOT EXISTS members(
        email TEXT PRIMARY KEY, backend TEXT UNIQUE NOT NULL, subject TEXT UNIQUE,
        active INTEGER NOT NULL DEFAULT 1, invitation BLOB);
      CREATE TABLE IF NOT EXISTS challenges(digest BLOB PRIMARY KEY,scope TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS devices(
        digest BLOB PRIMARY KEY, email TEXT NOT NULL REFERENCES members(email),
        scope TEXT NOT NULL, ticket TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS devices_email ON devices(email);
    """)
    # Older directories may contain unclaimed invitations without a deadline.
    if not any(column["name"] == "invite_until" for column in db.execute("PRAGMA table_info(members)")):
        with db:
            db.execute("BEGIN IMMEDIATE")
            if not any(column["name"] == "invite_until" for column in db.execute("PRAGMA table_info(members)")):
                db.execute("ALTER TABLE members ADD COLUMN invite_until INTEGER NOT NULL DEFAULT 0")
    return db


def email_address(email):
    if not isinstance(email, str) or len(email) > 254 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
        raise ValueError("Supply a Google account email address.")
    return email.lower()


def invite(db, email, backend):
    email = email_address(email)
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", backend):
        raise ValueError("Use the configured VM name for this invite.")
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT backend,active,subject FROM members WHERE email=?", (email,)).fetchone()
        if row:
            if row["backend"] != backend or not row["active"]:
                raise ValueError("This account already has a reserved VM.")
            if row["subject"]:
                return
        elif db.execute("SELECT 1 FROM members WHERE backend=?", (backend,)).fetchone():
            raise ValueError("This VM is already reserved.")
        token = secrets.token_urlsafe(32)
        digest = hashlib.sha256(token.encode()).digest()
        db.execute("""INSERT INTO members(email,backend,invitation,invite_until) VALUES(?,?,?,?)
                      ON CONFLICT(email) DO UPDATE SET invitation=excluded.invitation,invite_until=excluded.invite_until""",
                   (email, backend, digest, int(time.time())+MEMBER_TTL))
        return token


def handle(db, data):
    action = data.get("action")
    scope = data.get("scope")
    if scope not in ("workspace", "owner"):
        raise Denied()
    now = int(time.time())
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM devices WHERE expires<=?", (now,))
        db.execute("DELETE FROM challenges WHERE expires<=?", (now,))
        if action == "challenge":
            token = secrets.token_urlsafe(32)
            db.execute("INSERT INTO challenges VALUES(?,?,?)", (hashlib.sha256(token.encode()).digest(), scope, now+300))
            return {"nonce": token}
        if action in ("authorize", "issue"):
            email, subject = email_address(data.get("email")), data.get("subject")
            if not isinstance(subject, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,255}", subject):
                raise Denied()
            row = db.execute("SELECT * FROM members WHERE active=1 AND email=?", (email,)).fetchone()
            if not row or (scope == "owner" and row["backend"] != "primary"):
                raise Denied()
            if row["subject"] and row["subject"] != subject:
                raise Denied()
            if row["subject"] is None:
                if now >= row["invite_until"]:
                    raise Denied()
                invitation = data.get("invitation")
                if not isinstance(invitation, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", invitation) or not secrets.compare_digest(
                        hashlib.sha256(invitation.encode()).digest(), row["invitation"]):
                    raise Denied()
            if action == "authorize":
                challenge = data.get("nonce")
                if not isinstance(challenge, str) or not db.execute(
                        "DELETE FROM challenges WHERE digest=? AND scope=?",
                        (hashlib.sha256(challenge.encode()).digest(), scope)).rowcount:
                    raise Denied()
                return {"backend": row["backend"]}
            ticket = data.get("ticket")
            if data.get("backend") != row["backend"] or not isinstance(ticket, str) or not re.fullmatch(r"[A-Za-z0-9+/=_%.:-]{1,4096}", ticket):
                raise Denied()
            # The first successful sign-in binds the invited address to Google's stable subject.
            db.execute("UPDATE members SET subject=?, invitation=NULL WHERE email=?", (subject, email))
            token = secrets.token_urlsafe(32)
            ttl = OWNER_TTL if scope == "owner" else MEMBER_TTL
            db.execute("INSERT INTO devices VALUES(?,?,?,?,?)",
                       (hashlib.sha256(token.encode()).digest(), email, scope, ticket, now+ttl))
            return {"token": token, "ttl": ttl}
        token = data.get("token")
        if action not in ("session", "logout") or not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            raise Denied()
        digest = hashlib.sha256(token.encode()).digest()
        row = db.execute("""SELECT backend,ticket,expires FROM devices JOIN members USING(email)
                            WHERE digest=? AND active=1 AND scope=? AND expires>?""", (digest, scope, now)).fetchone()
        if not row:
            raise Denied()
        if action == "logout":
            db.execute("DELETE FROM devices WHERE digest=?", (digest,))
        return dict(row)


class Handler(BaseHTTPRequestHandler):
    # Already-accepted systemd socket. Nginx authenticates the gateway's client certificate.
    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            if self.path != "/trio/identity" or not 0 < length <= 8192:
                raise ValueError()
            with closing(connect(DATABASE)) as db:
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError()
                result = handle(db, data)
            status = 200
        except (Denied, sqlite3.IntegrityError):
            status, result = 403, {}
        except (TypeError, ValueError):
            status, result = 400, {}
        except (OSError, sqlite3.Error):
            status, result = 503, {}
        body = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def main():
    os.umask(0o077)
    if sys.argv[1:] == ["--serve"]:
        with socket.socket(fileno=0) as sock:
            sock.settimeout(5)
            Handler(sock, ("local", 0), None)
        return
    parser = argparse.ArgumentParser(description="Manage private Google workspace invitations")
    subs = parser.add_subparsers(dest="action", required=True)
    add = subs.add_parser("invite")
    add.add_argument("email")
    add.add_argument("backend", help="primary for the existing owner, or a dedicated member VM")
    for name in ("disable", "restore"):
        subs.add_parser(name).add_argument("email")
    subs.add_parser("list")
    args = parser.parse_args()
    with closing(connect(DATABASE)) as db, db:
        if args.action == "list":
            for row in db.execute("SELECT email,backend,active,subject IS NOT NULL FROM members ORDER BY email"):
                print(*row)
        elif args.action == "invite":
            token = invite(db, args.email, args.backend)
            print("https://explore-trio.vercel.app/signin.html#invite=" + token if token else "Already enrolled.")
        else:
            email = email_address(args.email)
            if not db.execute("UPDATE members SET active=? WHERE email=?", (int(args.action == "restore"), email)).rowcount:
                raise ValueError("Unknown account.")
            db.execute("DELETE FROM devices WHERE email=?", (email,))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, sqlite3.IntegrityError) as error:
        sys.exit(str(error))
