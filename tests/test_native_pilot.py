import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

import trio_modal_jobs as jobs
import trio_native_pilot as pilot


class NativePilotTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "jobs.db"
        self.start = Mock()
        stub = patch.object(pilot, "preflight", return_value={"role": "contributor", "ready": True})
        self.preflight = stub.start()
        self.addCleanup(stub.stop)

    def request(self, action, **args):
        return jobs.handle({"type": "modal-" + action, **args}, path=self.path, start=self.start)

    def quote(self):
        return self.request("quote", spec={"kind": pilot.KIND})

    def approve(self, job):
        return self.request("approve", id=job["id"], approveUsd=job["usd"])

    def test_free_quote_and_snapshot_binding(self):
        response = self.quote()
        self.assertTrue(response["connected"])
        self.assertEqual(response["preflight"]["role"], "contributor")
        job = response["job"]
        self.assertEqual(job["usd"], "0.2190")
        self.assertEqual(len(job["spec"]["sha256"]), 64)
        self.assertIn("@sha256:", job["spec"]["image"])
        self.assertEqual(len(job["spec"]["tasks"]) * job["spec"]["samples_per_task"], 4)
        self.start.assert_not_called()
        with self.assertRaises(jobs.JobError):
            self.request("quote", spec={"kind": pilot.KIND, "gpu": "H100"})
        with self.assertRaises(jobs.JobError):
            self.request("approve", id=job["id"], approveUsd="0")
        with patch.object(pilot, "REVISION", "other-model-revision"), self.assertRaises(jobs.JobError):
            self.approve(job)
        self.start.assert_not_called()

    def test_isolated_legacy_draft_and_old_database(self):
        draft = subprocess.run([sys.executable, "-I", jobs.__file__, "--draft", "-"], input="python -V",
                               capture_output=True, text=True, check=True, cwd="/")
        self.assertIn("dashboard.html#modal-jobs?", draft.stdout)
        with sqlite3.connect(self.path) as db:
            db.execute("""CREATE TABLE jobs(id TEXT PRIMARY KEY, created INTEGER, spec TEXT, usd TEXT,
                          price_date TEXT, state TEXT DEFAULT 'quoted', approved INTEGER, sandbox TEXT, detail TEXT)""")
        job = self.quote()["job"]
        self.approve(job)
        with jobs.connect(self.path) as db:
            db.execute("UPDATE jobs SET state='running', updated=?, sandbox='fc-stale' WHERE id=?",
                       (int(time.time()) - 800, job["id"]))
        stale = self.request("list")["jobs"][0]
        self.assertEqual((stale["state"], stale["sandbox"]), ("check Modal", "fc-stale"))
        self.assertIn("trio-e1-" + job["id"], stale["detail"])

    def test_only_approved_worker_can_submit_and_rechecks_access_and_digest(self):
        job = self.quote()["job"]
        with patch.object(pilot, "run") as run:
            jobs.submit(job["id"], path=self.path, get_client=Mock())
            run.assert_not_called()
            self.approve(job)
            self.preflight.return_value = {"ready": False, "detail": "Read-only viewer."}
            jobs.submit(job["id"], path=self.path, get_client=Mock())
            run.assert_not_called()
        record = self.request("list")["jobs"][0]
        self.assertEqual((record["state"], record["detail"]), ("not submitted", "Read-only viewer."))
        fresh = self.quote()["job"]
        self.approve(fresh)
        with patch.object(pilot, "TIMEOUT", 500), patch.object(pilot, "run") as run:
            jobs.submit(fresh["id"], path=self.path, get_client=Mock())
            run.assert_not_called()
        self.assertEqual(self.request("list")["jobs"][0]["state"], "not submitted")

    def sdk(self):
        sdk = MagicMock()
        sdk.exception.RemoteError = type("RemoteError", (Exception,), {})
        sdk.exception.ExecutionError = type("ExecutionError", (Exception,), {})
        app = sdk.App.return_value
        app.app_id = "ap-test"
        function = app.function.return_value.return_value
        call = function.spawn.return_value
        call.object_id = "fc-test"
        return sdk, app, function, call

    def submit_once(self, job, sdk):
        with patch.dict(sys.modules, modal=sdk):
            jobs.submit(job["id"], path=self.path, get_client=lambda: "fixed-client")
            jobs.submit(job["id"], path=self.path, get_client=lambda: "fixed-client")
        return self.request("list")["jobs"][0]

    def test_native_launch_resources_result_and_replay(self):
        job = self.quote()["job"]
        self.approve(job)
        sdk, app, fn, call = self.sdk()
        rows = [{"task_id": key, "text": "sample"} for key, _ in pilot.TASKS for _ in range(2)]
        call.get.return_value = rows
        files = []

        def capture(path, remote):
            files.append((Path(path).read_bytes(), remote))
            return "trusted-image"

        sdk.Image.from_registry.return_value.add_local_file.side_effect = capture
        result = self.submit_once(job, sdk)
        self.assertEqual(result["state"], "completed")
        self.assertEqual(result["sandbox"], "fc-test")
        self.assertEqual(json.loads(result["detail"]), rows)
        self.assertEqual(files, [(Path(pilot.__file__).read_bytes(), "/root/trio_native_pilot.py")])
        self.assertEqual(sdk.Image.from_registry.call_args.args[0], pilot.IMAGE)
        sdk.App.assert_called_once_with("trio-e1-" + job["id"], include_source=False)
        app.run.assert_called_once_with(client="fixed-client", environment_name="main", detach=False)
        app.function.assert_called_once_with(image="trusted-image", gpu="L4", cpu=(2, 2), memory=(32768, 32768),
                                             timeout=600, startup_timeout=120, max_containers=1, min_containers=0,
                                             scaledown_window=2, max_inputs=1, retries=0, restrict_modal_access=True)
        fn.spawn.assert_called_once()
        self.assertLessEqual(fn.spawn.call_args.args[0], time.time() + 720)
        self.assertLessEqual(call.get.call_args.kwargs["timeout"], 720)
        sdk.Secret.assert_not_called()
        sdk.Volume.assert_not_called()
        sdk.Sandbox.create.assert_not_called()

    def test_timeout_and_lost_spawn_response_never_resubmit(self):
        for timed_out in (True, False):
            job = self.quote()["job"]
            self.approve(job)
            sdk, _, fn, call = self.sdk()
            if timed_out:
                call.get.side_effect = TimeoutError()
            else:
                fn.spawn.side_effect = ConnectionError()
            result = self.submit_once(job, sdk)
            self.assertEqual(result["state"], "timed out" if timed_out else "check Modal")
            fn.spawn.assert_called_once()
            if timed_out:
                call.cancel.assert_called_once_with(terminate_containers=True)

    def test_permission_error_identifies_submitter_and_operation(self):
        for reason, expected in (("no app_create access", "app creation"), ("permission denied reading an image", "operation")):
            job = self.quote()["job"]
            self.approve(job)
            sdk, app, _, _ = self.sdk()
            app.run.side_effect = RuntimeError(reason)
            result = self.submit_once(job, sdk)
            self.assertEqual(result["state"], "permission denied")
            self.assertIn("owner submitter", result["detail"])
            self.assertIn(expected, result["detail"])

    def test_generator_matches_task_schema_and_checkpoint(self):
        sdk = Mock()
        source = Mock()
        source.snapshot_download.return_value = "/model"
        sample = SimpleNamespace(text=" output ", token_ids=[1, 2], finish_reason="stop")
        engine = sdk.LLM.return_value
        engine.chat.return_value = [SimpleNamespace(outputs=[sample, sample]) for _ in pilot.TASKS]
        with patch.dict(sys.modules, vllm=sdk, huggingface_hub=source), patch("signal.alarm"), patch.dict("os.environ"):
            rows = pilot.generate(time.time() + 600)
        self.assertEqual(len(rows), 4)
        self.assertEqual(source.snapshot_download.call_args.kwargs["revision"], pilot.REVISION)
        self.assertIs(source.snapshot_download.call_args.kwargs["token"], False)
        self.assertIs(sdk.LLM.call_args.kwargs["trust_remote_code"], False)
        self.assertEqual(sdk.LLM.call_args.kwargs["load_format"], "safetensors")
        sdk.SamplingParams.assert_called_once_with(n=2, temperature=1.0, max_tokens=128, seed=0)
        self.assertEqual(engine.chat.call_args.args[0], [[{"role": "user", "content": p}] for _, p in pilot.TASKS])
        self.assertEqual([(row["task_id"], row["sample_idx"]) for row in rows],
                         [(task, i) for task, _ in pilot.TASKS for i in (0, 1)])
        self.assertEqual(rows[0]["usage"], {"completion_tokens": 2})
        self.assertEqual(rows[0]["text"], "output")
        with self.assertRaises(TimeoutError):
            pilot.generate(time.time() - 10)
