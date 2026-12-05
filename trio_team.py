"""One coordinator round, three independent work orders, and a shared review."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import time

from trio_linux import PROVIDERS, paste_prompt, send_lock, tmux, wait_for_editors
from trio_synthesis import lead_response
from trio_transcripts import public_text, record_prompt, room_db

INSTRUCTIONS = """You coordinate Claude, Codex and Antigravity on one shared plan.
Take the user's round objective as the scope; the plan is reference material.
Assign three distinct, useful tasks that can begin independently. Identify the specific
deliverable and a check for each. Assign disjoint files if edits are requested. Assign
offline preparation or a review link for any billable experiment. Never authorize a
paid run. Return only a JSON object with exactly three string fields: claude, codex,
agy. Use at most 900 characters per assignment. Do not do the workers' tasks."""
ACTIVE = ("queued", "planning", "dispatching")
SCHEMA = """CREATE TABLE IF NOT EXISTS team_runs(
    id TEXT PRIMARY KEY, created REAL NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL,
    source TEXT NOT NULL, objective TEXT NOT NULL, root TEXT NOT NULL, panes TEXT NOT NULL,
    turn TEXT)"""


def read_plan(root, source):
    if not isinstance(source, str) or len(source) > 512 or not source.isprintable():
        raise ValueError("Enter a workspace-relative plan path.")
    path = Path(source)
    if path.is_absolute() or ".." in path.parts or path.suffix.lower() not in (".md", ".txt"):
        raise ValueError("Choose a .md or .txt file inside this workspace.")
    try:
        with ExitStack() as stack:
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            stack.callback(os.close, fd)
            for part in path.parts[:-1]:
                fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                stack.callback(os.close, fd)
            fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(fd, "rb") as f:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise ValueError("Choose a regular plan file.")
                data = f.read(49153)
        if len(data) > 49152:
            raise ValueError("Use a plan of up to 48 KiB.")
        plan = data.decode("utf-8")
    except (OSError, UnicodeError):
        raise ValueError("Could not read this workspace plan as UTF-8.") from None
    if not public_text(plan):
        raise ValueError("The plan must contain shareable text without credentials.")
    return plan


def folder(root, room, ident):
    return Path(root) / "team-runs" / room / ident


def status(room):
    with room_db(room) as db:
        if db is None or not db.execute("SELECT 1 FROM sqlite_master WHERE name='team_runs'").fetchone():
            return None
        row = db.execute("""SELECT j.id,j.source,j.state,j.detail,j.created,j.turn,t.state AS review
            FROM team_runs j LEFT JOIN transcript_turns t ON t.id=j.turn ORDER BY j.created DESC LIMIT 1""").fetchone()
        if not row:
            return None
        result = dict(row)
        if row["state"] in ACTIVE and time.time() - row["created"] > 180:
            result.update(state="interrupted", detail="Round interrupted. Check the work order and panes before starting another.")
        return result


def update(room, ident, state, detail, turn=None):
    with room_db(room) as db:
        if db is not None:
            db.execute("UPDATE team_runs SET state=?,detail=?,turn=? WHERE id=?", (state, detail, turn, ident))


def start(room, request, panes):
    ident, source, goal = (request.get(key) for key in ("id", "path", "goal"))
    if not isinstance(ident, str) or not re.fullmatch("[0-9a-f]{32}", ident):
        raise ValueError("Invalid team round ID.")
    if not isinstance(goal, str) or not public_text(goal) or len(goal)>2000 or any(not (c.isprintable() or c=="\n") for c in goal):
        raise ValueError("Enter a shareable objective of up to 2,000 characters.")
    root = Path(tmux("display-message", "-p", "-t", "="+room+":", "#{session_path}")).resolve()
    if any(panes[n][2] for n in PROVIDERS):
        raise ValueError("All three worker panes must be running.")
    work = folder(root, room, ident)
    with room_db(room, create=True) as db:
        if db is None:
            raise ValueError("Session unavailable.")
        db.execute("BEGIN IMMEDIATE")
        db.execute(SCHEMA)
        if db.execute("SELECT 1 FROM team_runs WHERE id=?", (ident,)).fetchone():
            return
        if db.execute("SELECT 1 FROM team_runs WHERE state IN ('queued','planning','dispatching') AND created>?", (time.time()-180,)).fetchone():
            raise ValueError("The coordinator is already preparing a round.")
        plan = read_plan(root, source)
        if work.resolve() != work:
            raise ValueError("The team output directory must be inside the workspace.")
        work.mkdir(mode=0o700, parents=True)
        (work/"plan.md").write_text(plan)
        for name in PROVIDERS:
            (work/name).mkdir()
        db.execute("INSERT INTO team_runs VALUES(?,?,'queued',?,?,?,?,?,NULL)", (
            ident,time.time(),"Preparing work orders…",source,goal.strip(),str(root),
            json.dumps({n:[panes[n][1],panes[n][3]] for n in PROVIDERS})))
    try:
        env = dict(os.environ)
        env["PATH"] = tmux("show-environment","-g","PATH").removeprefix("PATH=")
        subprocess.Popen([sys.executable,str(Path(__file__).resolve()),room,ident], env=env, cwd=root,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except (OSError, subprocess.SubprocessError):
        update(room,ident,"error","The coordinator process could not start. No work orders were sent.")
        raise ValueError("The coordinator process could not start.") from None


def assignments(plan, goal):
    answer = lead_response(INSTRUCTIONS, {"objective": goal, "plan": plan}).strip()
    if answer.startswith("```") and answer.endswith("```"):
        answer = answer.partition("\n")[2][:-3].strip()
    try:
        tasks = json.loads(answer)
        if set(tasks) != set(PROVIDERS) or len(set(tasks.values())) != 3:
            raise ValueError
        for task in tasks.values():
            if not isinstance(task,str) or not public_text(task) or len(task)>1400 or any(not (c.isprintable() or c=="\n") for c in task):
                raise ValueError
    except (ValueError, TypeError, AttributeError):
        raise ValueError("The coordinator did not return three distinct work orders. Nothing was sent.") from None
    return tasks


def run(room, ident):
    from trio_web import agent_panes
    with room_db(room) as db:
        if db is None or not db.execute("UPDATE team_runs SET state='planning' WHERE id=? AND state='queued'",(ident,)).rowcount:
            return
        row = db.execute("SELECT * FROM team_runs WHERE id=?",(ident,)).fetchone()
    root = Path(row["root"])
    work = folder(root, room, ident)
    relative = work.relative_to(root).as_posix()
    sent = {}
    try:
        tasks = assignments((work/"plan.md").read_text(),row["objective"])
        descriptions = "\n\n".join(f"## {n}\n{tasks[n]}" for n in PROVIDERS)
        (work/"assignments.md").write_text(f"# Team round\n\nPlan: {row['source']}\n\n{row['objective']}\n\n{descriptions}\n")
        with send_lock(room):
            if time.time() - row["created"] > 160:
                raise ValueError("Work orders saved. This round expired before dispatch.")
            update(room,ident,"dispatching","Sending individual work orders…")
            current = agent_panes(room)
            expected = json.loads(row["panes"])
            if any(current[n][2] or expected[n]!=[current[n][1],current[n][3]] for n in PROVIDERS):
                raise ValueError("Worker panes changed during planning. No work orders were sent.")
            pending = wait_for_editors({n:current[n][1] for n in PROVIDERS}, 8, fresh=True)
            if pending:
                raise ValueError("Work orders saved. Clear the input or finish the turn in "+", ".join(pending)+" before starting another round.")
            started = time.time()
            for name in PROVIDERS:
                msg = (f"Trio team round {ident}. You are the {name} worker. Read {relative}/plan.md and "
                       f"{relative}/assignments.md in the shared workspace. Execute only your assignment: {tasks[name]}\n\n"
                       f"Round objective: {row['objective']}\n"
                       f"Save your report and independent artifacts in {relative}/{name}/. Put your findings, "
                       "evidence, artifact paths and blockers in your final reply for the lead. "
                       "For launch readiness, run trio-readiness and cite the exact pilot and recorded outcome. "
                       "Prepare review links for billable jobs and stop before any paid run or inference.")
                try:
                    paste_prompt(current[name][1], msg)
                    sent[name] = msg
                except subprocess.SubprocessError:
                    break  # Delivery may be ambiguous. Never replay a work order automatically.
            missing = [n for n in PROVIDERS if n not in sent]
            brief = (f"Coordinator review of {row['source']} · {row['objective']}\n\n"
                     f"Work order: {relative}/assignments.md\n{descriptions}\n\n"
                     "Review the reported evidence for each assignment. Identify completed work, blockers, "
                     "remaining dependencies and any approvals needed.")
            if missing:
                brief += "\nUnconfirmed dispatch: " + ", ".join(missing)
            turn = record_prompt(room,brief,sent,started_at=started) if sent else None
            if not turn:
                raise ValueError("Could not track this round. Inspect the panes before attempting another dispatch.")
            detail = "Work orders sent to "+", ".join(sent)+"."
            if missing:
                detail += " Unconfirmed: "+", ".join(missing)+". Inspect the panes before retrying."
            update(room,ident,"partial" if missing else "assigned",detail,turn)
    except Exception as exc:
        # Never include a subprocess payload, credential, or raw provider output in a status.
        detail = str(exc) if isinstance(exc,ValueError) and type(exc) is ValueError else "Coordinator failed. Inspect the panes and work order before retrying."
        update(room,ident,"error",detail)


if __name__ == "__main__":
    run(*sys.argv[1:])
