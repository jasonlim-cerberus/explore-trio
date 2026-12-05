import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

import trio_modal_jobs as jobs


class ModalApprovalTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "jobs.db"
        self.spec = dict(script="python -V", cores=1, gib=1, gpu="none", seconds=60)
        self.start = Mock()

    def request(self, action, **fields):
        return jobs.handle(dict(type="modal-" + action, **fields), path=self.path, start=self.start)

    def test_quote_and_approval(self):
        job = self.request("quote", spec=self.spec)["job"]
        self.assertEqual(job["usd"], "0.0028")
        self.assertEqual(self.request("list")["jobs"], [])
        self.start.assert_not_called()
        approval = dict(id=job["id"], approveUsd=job["usd"])
        for change in (dict(approveUsd="0"), dict(spec={**self.spec, "seconds":600}), dict(id="missing")):
            with self.assertRaises(jobs.JobError):
                self.request("approve", **{**approval, **change})
        with patch.object(time, "time", return_value=job["expires"]):
            with self.assertRaises(jobs.JobError):
                self.request("approve", **approval)
        self.start.assert_not_called()
        self.request("approve", **approval)
        self.start.assert_called_once_with(job["id"])
        self.assertEqual(self.request("list")["jobs"][0]["spec"], self.spec)

    def test_concurrent_retries_make_one_bounded_submission(self):
        import sys
        spec = {**self.spec, "gpu":"L4", "seconds":90}
        quote = self.request("quote", spec=spec)["job"]
        self.assertEqual(quote["usd"], "0.0227")
        self.request("approve", id=quote["id"], approveUsd=quote["usd"])
        modal, client = Mock(), Mock()
        modal.Sandbox.create.return_value.object_id = "sb-fixture"
        barrier = threading.Barrier(2)
        def run(_):
            barrier.wait(5)
            jobs.submit(quote["id"], path=self.path, get_client=lambda:client)
        with patch.dict(sys.modules, modal=modal), ThreadPoolExecutor(2) as pool:
            list(pool.map(run, range(2)))
        modal.Sandbox.create.assert_called_once_with("/bin/sh", "-c", spec["script"],
            name="trio-"+quote["id"], app=modal.App.lookup.return_value, image=modal.Image.debian_slim.return_value,
            client=client, environment_name="main", cpu=(1,1), memory=(1024,1024), timeout=90, gpu="L4", block_network=True)
        modal.App.lookup.assert_called_once_with("trio-jobs", client=client, environment_name="main", create_if_missing=True)
        self.assertEqual(self.request("approve", id=quote["id"], approveUsd=quote["usd"])["job"]["sandbox"], "sb-fixture")
        self.start.assert_called_once()

    def test_unknown_outcome_and_workspace_rejection_are_not_retried(self):
        import sys
        modal = Mock()
        modal.Sandbox.create.side_effect = TimeoutError()
        for client, state in [(Mock(side_effect=jobs.JobError("Wrong workspace.")), "not submitted"), (Mock(), "check Modal")]:
            q = self.request("quote", spec=self.spec)["job"]
            fields = dict(id=q["id"], approveUsd=q["usd"])
            self.request("approve", **fields)
            with patch.dict(sys.modules, modal=modal):
                jobs.submit(q["id"], path=self.path, get_client=client)
                jobs.submit(q["id"], path=self.path, get_client=client)
            self.assertEqual(self.request("approve", **fields)["job"]["state"], state)
        modal.Sandbox.create.assert_called_once()

    def test_invalid_input_is_rejected(self):
        for change in (dict(cores=True), dict(gib=0), dict(script=""), dict(gpu=[]), dict(seconds=86401), dict(workspace="other")):
            with self.assertRaises(jobs.JobError):
                self.request("quote", spec={**self.spec, **change})
        self.start.assert_not_called()
