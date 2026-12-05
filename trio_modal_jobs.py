"""Owner-approved, single-container jobs for the numbness-modal workspace."""

import asyncio
from contextlib import closing
from decimal import Decimal, ROUND_UP
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
import uuid

if __name__ == "__main__" and sys.flags.isolated:
    # The deployed trio-modal wrapper uses -I to ignore user-installed modules.
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import trio_litellm_pilot
import trio_modal_project
import trio_native_pilot
from trio_readiness import stale_limit

WORKSPACE = "numbness-modal"
ENVIRONMENT = "main"
APP = "trio-jobs"
DATABASE = Path("/var/lib/trio-archive/modal-jobs.sqlite3")
PYTHON = "/opt/trio/modal-venv/bin/python"
PRICE_DATE = "2026-12-04"
# USD/second, https://modal.com/pricing (Sandbox CPU and memory, standard GPU).
GPU = {"none": "0", "T4": ".000150", "L4": ".000206", "A10": ".000275",
       "L40S": ".000553", "A100-40GB": ".000608", "A100-80GB": ".000747",
       "H100": ".001192", "H200": ".001386", "B200": ".002081"}
CPU_RATE, RAM_RATE = Decimal(".00003942"), Decimal(".00000667")
TTL = 900


class JobError(ValueError):
    pass


def estimate(spec):
    if isinstance(spec, dict):
        try:
            if spec.get("kind") == trio_native_pilot.KIND:
                return trio_native_pilot.revalidate(spec)
            if spec.get("kind") == "litellm-pilot":
                return trio_litellm_pilot.revalidate(spec)
        except ValueError as exc:
            raise JobError(str(exc)) from None
    fields = {"script", "cores", "gib", "seconds", "gpu"}
    if not isinstance(spec, dict) or set(spec) not in (fields, fields | {"project"}):
        raise JobError("Specify the command, CPU, memory, GPU and timeout.")
    if "project" in spec and spec["project"] != trio_modal_project.PROJECT:
        raise JobError("Unknown Modal sandbox project.")
    if not isinstance(spec["script"], str) or not spec["script"].strip() or len(spec["script"].encode()) > 4096 or "\x00" in spec["script"]:
        raise JobError("Enter a shell command of up to 4096 bytes.")
    for key, high in (("cores", 64), ("gib", 256), ("seconds", 86400)):
        if type(spec[key]) is not int or not 1 <= spec[key] <= high:
            raise JobError(f"{key} must be a whole number between 1 and {high}.")
    if not isinstance(spec["gpu"], str) or spec["gpu"] not in GPU:
        raise JobError("Choose an available GPU.")
    rate = CPU_RATE * spec["cores"] + RAM_RATE * spec["gib"] + Decimal(GPU[spec["gpu"]])
    return str((rate * spec["seconds"]).quantize(Decimal(".0001"), rounding=ROUND_UP))


def connect(path):
    db = sqlite3.connect(path, timeout=8)
    db.row_factory = sqlite3.Row
    db.execute("""CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, created INTEGER NOT NULL, spec TEXT NOT NULL, usd TEXT NOT NULL,
        price_date TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'quoted', approved INTEGER,
        sandbox TEXT, detail TEXT, updated INTEGER)""")
    if not any(col["name"] == "updated" for col in db.execute("PRAGMA table_info(jobs)")):
        with db:
            db.execute("BEGIN IMMEDIATE")
            if not any(col["name"] == "updated" for col in db.execute("PRAGMA table_info(jobs)")):
                db.execute("ALTER TABLE jobs ADD COLUMN updated INTEGER")
    return db


def public(row):
    job = {**dict(row), "spec": json.loads(row["spec"]), "expires": row["created"] + TTL}
    kind, state = job["spec"].get("kind"), job["state"]
    if state in ("approved", "starting", "preparing", "running"):
        # Image provisioning can take longer than submission. The two pilot workers have
        # different execution deadlines. Keep the last known remote ID for reconciliation.
        threshold = stale_limit(kind, state)
        if time.time() - (job["updated"] or job["approved"]) > threshold:
            service = "LiteLLM" if kind == "litellm-pilot" else "Modal"
            reference = "trio-e1-" + job["id"] if kind == trio_native_pilot.KIND else "trio-" + job["id"]
            if kind == "litellm-pilot":
                reference = job["id"] + " in the owner result journal"
            job.update(state="check " + service, detail=f"No update from the {state} worker for {threshold // 60} minutes. Check {reference} before approving another run.")
    return job


def launch(job_id):
    subprocess.Popen([PYTHON, str(Path(__file__).resolve()), "--submit", job_id],
                     cwd="/", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)


def connection_status():
    """Use a fresh SDK process so a new browser login is visible to existing tabs."""
    try:
        check = subprocess.run([PYTHON, str(Path(__file__).resolve()), "--verify"],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=8)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return check.returncode == 0


def handle(request, *, path=DATABASE, start=launch):
    action = request["type"]
    now = int(time.time())
    with closing(connect(path)) as db:
        if action == "modal-quote":
            spec = request.get("spec")
            extra = {}
            try:
                if isinstance(spec, dict) and spec.get("kind") == trio_native_pilot.KIND:
                    spec = trio_native_pilot.prepare(spec)
                    usd = estimate(spec)
                    access = trio_native_pilot.preflight()
                    extra = {"connected": access["ready"], "preflight": access}
                elif isinstance(spec, dict) and spec.get("kind") == "litellm-pilot":
                    spec, usd = trio_litellm_pilot.prepare(spec)
                    extra = {"connected": True}
                else:
                    usd = estimate(spec)
            except ValueError as exc:
                raise JobError(str(exc)) from None
            job_id = uuid.uuid4().hex
            with db:
                db.execute("DELETE FROM jobs WHERE state='quoted' AND created<=?", (now-TTL,))
                db.execute("INSERT INTO jobs(id,created,spec,usd,price_date) VALUES(?,?,?,?,?)",
                           (job_id, now, json.dumps(spec), usd, PRICE_DATE))
            return {"job": public(db.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()), **extra}
        if action == "modal-list":
            rows = db.execute("SELECT * FROM jobs WHERE approved IS NOT NULL ORDER BY approved DESC, rowid DESC LIMIT 20")
            return {"jobs": [public(row) for row in rows]}
        if action != "modal-approve":
            raise JobError("Unknown job action.")
        if set(request) - {"type", "requestId", "id", "approveUsd"} or not isinstance(request.get("id"), str):
            raise JobError("Approve the estimate that was displayed.")
        job_id = request["id"]
        with db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
            if not row or request.get("approveUsd") != row["usd"]:
                raise JobError("Get a new estimate and approve its displayed amount.")
            if row["state"] == "quoted":
                if row["created"] + TTL <= now or row["price_date"] != PRICE_DATE or estimate(json.loads(row["spec"])) != row["usd"]:
                    raise JobError("The estimate expired. Review a new estimate.")
                db.execute("UPDATE jobs SET state='approved', approved=? WHERE id=?", (now, job_id))
            elif row["state"] != "approved" or now - row["approved"] > 300:
                return {"job": public(row)}
        # Retrying an approval can recover a process launch interrupted after commit.
        # Only one worker can claim this job, even across tabs and disconnects.
        start(job_id)
        return {"job": public(db.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone())}


def verified_client():
    import modal
    from modal.config import _lookup_workspace, config
    if config["server_url"] != "https://api.modal.com":
        raise JobError("The Modal API endpoint is misconfigured.")
    token = tuple(config.get(k, profile=WORKSPACE, use_env=False) for k in ("token_id", "token_secret"))
    if not all(token):
        raise JobError("Connect the VM to numbness-modal and request a new estimate.")
    identity = asyncio.run(_lookup_workspace("https://api.modal.com", *token))
    if identity.username != WORKSPACE:
        raise JobError("The credential belongs to another Modal workspace.")
    return modal.Client.from_credentials(*token)


def sandbox_shell(script):
    first = script.partition("\n")[0].rstrip("\r")
    return "/bin/bash" if first in ("#!/bin/bash", "#!/usr/bin/env bash") else "/bin/sh"


def submit(job_id, *, path=DATABASE, get_client=verified_client):
    with closing(connect(path)) as db:
        with db:
            if not db.execute("UPDATE jobs SET state='starting' WHERE id=? AND state='approved'", (job_id,)).rowcount:
                return
        row = db.execute("SELECT spec,usd,approved FROM jobs WHERE id=?", (job_id,)).fetchone()
        spec = json.loads(row["spec"])
        if spec.get("kind"):
            def progress(state, remote, detail):
                with db:
                    db.execute("UPDATE jobs SET state=?,sandbox=?,detail=?,updated=? WHERE id=?",
                               (state, remote, detail, int(time.time()), job_id))
            try:
                if time.time() - row["approved"] > 300:
                    raise JobError("Approval expired before submission. Get a new quote.")
                if estimate(spec) != row["usd"]:
                    raise JobError("The pilot estimate changed. Get a new quote.")
                if spec["kind"] == trio_native_pilot.KIND:
                    access = trio_native_pilot.preflight()
                    if not access["ready"]:
                        raise JobError(access["detail"])
                    trio_native_pilot.run(spec, job_id, get_client(), progress)
                elif spec["kind"] == "litellm-pilot":
                    progress("running", None, "Submitting the approved LiteLLM pilot.")
                    detail = trio_litellm_pilot.submit(job_id, spec)
                    progress("completed", None, detail)
                else:
                    raise JobError("Unknown pilot type.")
            except trio_litellm_pilot.SubmissionUncertain as exc:
                progress("check LiteLLM", None, str(exc))
            except ValueError as exc:
                progress("not submitted", None, str(exc))
            except Exception as exc:
                service = "Modal" if spec["kind"] == trio_native_pilot.KIND else "LiteLLM"
                progress("check " + service, None, f"{type(exc).__name__}. Check the provider before approving another run.")
            return
        import modal
        state, remote, detail = "not submitted", None, None
        try:
            client = get_client()
            if "project" in spec:
                estimate(spec)
                app = trio_modal_project.project_app(client, create=True)
            else:
                app = modal.App.lookup(APP, client=client, environment_name=ENVIRONMENT, create_if_missing=True)
            image = modal.Image.debian_slim(python_version="3.11")
            # A lost response from create is ambiguous. Never resubmit that approval.
            state = "check Modal"
            cores, mib = spec["cores"], spec["gib"] * 1024
            sandbox = modal.Sandbox.create(sandbox_shell(spec["script"]), "-c", spec["script"], name="trio-"+job_id,
                app=app, image=image, client=client, environment_name=ENVIRONMENT,
                cpu=(cores, cores), memory=(mib, mib), timeout=spec["seconds"],
                gpu=None if spec["gpu"] == "none" else spec["gpu"], block_network=True)
            remote, state = sandbox.object_id, "submitted"
        except (JobError, trio_modal_project.ProjectConflict) as exc:
            detail = str(exc)
        except Exception as exc:
            detail = f"{type(exc).__name__}. Check the Modal workspace for job trio-{job_id}."
        with db:
            db.execute("UPDATE jobs SET state=?,sandbox=?,detail=? WHERE id=?", (state, remote, detail, job_id))


def draft(args):
    import argparse
    from urllib.parse import urlencode
    parser = argparse.ArgumentParser(prog="trio-modal", description="Prepare an owner review link for a shell script.")
    parser.add_argument("file", help="UTF-8 shell script, or - for stdin")
    parser.add_argument("--gpu", choices=list(GPU), default="none")
    parser.add_argument("--cores", type=int, default=1)
    parser.add_argument("--gib", type=int, default=1)
    parser.add_argument("--seconds", type=int, default=60)
    parser.add_argument("--project", choices=[trio_modal_project.PROJECT], default=argparse.SUPPRESS)
    options = vars(parser.parse_args(args))
    path = options.pop("file")
    try:
        if path == "-":
            raw = sys.stdin.buffer.read(4097)
        else:
            with open(path, "rb") as stream:
                raw = stream.read(4097)
        options["script"] = raw.decode("utf-8")
        estimate(options)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    print("https://explore-trio.vercel.app/dashboard.html#modal-jobs?" + urlencode(options))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--draft"]:
        draft(sys.argv[2:])
        sys.exit(0)
    from trio_private_archive import owner_only
    owner_only()
    if sys.argv[1:] == ["--verify"]:
        try:
            verified_client()
        except JobError as exc:
            sys.exit(str(exc))
        except Exception as exc:
            sys.exit("Modal could not verify workspace access (" + type(exc).__name__ + ").")
        print("Verified " + WORKSPACE)
    elif len(sys.argv) == 3 and sys.argv[1] == "--submit":
        submit(sys.argv[2])
    else:
        sys.exit("Expected --verify or --submit JOB_ID")
