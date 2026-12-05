"""Publish the owner broker's verified pilot states for all three workers."""
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time

DATABASE = Path("/var/lib/trio-archive/modal-jobs.sqlite3")
REPORT = Path("/var/lib/trio-pilot-results/readiness.json")
DASHBOARD = "https://explore-trio.vercel.app/dashboard.html#modal-jobs?pilot="
SCOPES = {
    "native": ("e1-native-gpu", "", "E1 native GPU pilot", DASHBOARD + "native"),
    "smoke": ("litellm-pilot", "smoke", "LiteLLM one-call pilot", DASHBOARD + "litellm"),
    "paired": ("litellm-pilot", "paired", "LiteLLM paired pilot", DASHBOARD + "litellm&size=paired"),
}
STATES = {"approved", "preparing", "starting", "submitted", "running", "completed", "failed",
          "check Modal", "check LiteLLM", "permission denied", "timed out", "not submitted"}


def stale_limit(kind, state):
    return {"approved": 300, "starting": 300, "preparing": 1200,
            "running": 780 if kind == "e1-native-gpu" else 300}.get(state)


def note_quote(request_spec, result, path=DATABASE):
    if not isinstance(request_spec, dict):
        return
    scope = next((key for key, (kind, size, _, _) in SCOPES.items()
                  if request_spec.get("kind") == kind and (not size or request_spec.get("size", "smoke") == size)), None)
    if scope is None or set(request_spec) - {"kind", "size"} or ("size" in request_spec and scope == "native"):
        return
    # Keep this public status independent of private job commands, outputs and identities.
    with closing(sqlite3.connect(path, timeout=5)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS pilot_checks(scope TEXT PRIMARY KEY, checked INTEGER, ready INTEGER)")
        db.execute("INSERT OR REPLACE INTO pilot_checks VALUES(?,?,?)",
                   (scope, int(time.time()), int(result.get("connected") is True)))


def publish(path=DATABASE, dest=REPORT):
    snapshot = {"asOf": int(time.time()), "pilots": {}}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        checks = {}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='pilot_checks'").fetchone():
            checks = {scope: {"at": stamp, "ok": bool(ok)} for scope, stamp, ok in db.execute(
                "SELECT scope,checked,ready FROM pilot_checks")}
        for scope, (kind, size, _, _) in SCOPES.items():
            where = """FROM jobs WHERE approved IS NOT NULL AND json_extract(spec,'$.kind')=?
                       AND coalesce(json_extract(spec,'$.size'),'')=?"""
            row = db.execute("SELECT state,approved,updated " + where + " ORDER BY approved DESC,rowid DESC LIMIT 1",
                             (kind, size)).fetchone()
            success = db.execute("SELECT max(approved) " + where + " AND state='completed'", (kind, size)).fetchone()[0]
            state = row[0] if row and row[0] in STATES else None
            if row:
                limit = stale_limit(kind, state)
                if limit and snapshot["asOf"] - (row[2] or row[1]) > limit:
                    state = "check Modal" if scope == "native" else "check LiteLLM"
            snapshot["pilots"][scope] = {
                "preflight": checks.get(scope), "lastApproval": row[1] if row else None,
                "lastState": (state or "inspect owner dashboard") if row else None,
                "lastCompletedApproval": success,
            }
    with tempfile.NamedTemporaryFile("w", dir=dest.parent, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            json.dump(snapshot, stream)
            stream.flush()
            os.fchmod(stream.fileno(), 0o640)
            os.replace(tmp, dest)
        finally:
            tmp.unlink(missing_ok=True)


def stamp(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def report(path=REPORT):
    state = json.loads(path.read_text())
    text = [f"Owner broker status as of {stamp(state['asOf'])}.",
            "The shared account uses Modal Viewer in numbness-modal/main. Direct modal run requires "
            "app_create. For the project app use trio-modal app create collapse-propensity. "
            "For the fixed four-answer E1 GPU pilot use trio-modal review native, then approve the estimate."]
    if time.time() - state["asOf"] > 120:
        text.append("Status is stale. Open the owner review page for current evidence.")
    for key, (_, _, title, url) in SCOPES.items():
        info = state["pilots"][key]
        check = info["preflight"]
        evidence = "no recorded owner preflight"
        if check:
            outcome = ("passed" if check["ok"] else "failed")
            probe = "owner workspace role and app listing" if key == "native" else "model visibility and published token prices"
            evidence = f"{probe} {outcome} at {stamp(check['at'])}"
        approved = info["lastApproval"]
        actual = (f"latest approved job: {info['lastState']} (approved {stamp(approved)})" if approved else
                  "no approved job through this broker")
        verified = "completed run on record" if info["lastCompletedApproval"] else "no completed run on record"
        text.append(f"{title}: {evidence}; {actual}; {verified}.\n{url}")
    text.append("Only the owner can approve an estimate. A review link or catalog check does not run a pilot. "
                "These pilots cover fixed slices. Full Phase 1 has a separate scope.")
    return "\n".join(text)


if __name__ == "__main__":
    if sys.argv[1:2] == ["review"]:
        if len(sys.argv) != 3 or sys.argv[2] not in SCOPES:
            sys.exit("Usage: trio-modal review native|smoke|paired")
        print(SCOPES[sys.argv[2]][3])
    elif sys.argv[1:] == ["--publish"]:
        publish()
    elif not sys.argv[1:]:
        try:
            print(report())
        except (OSError, ValueError, KeyError):
            sys.exit("No current owner status available. Inspect the pilot in the owner dashboard.")
    else:
        sys.exit("Run trio-readiness to see the status of the three fixed pilots.")
