from contextlib import closing
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import trio_modal_jobs as jobs
import trio_readiness as readiness
import trio_synthesis


class SharedPilotStatus(unittest.TestCase):
    def test_only_fixed_pilot_summary_leaves_owner_db(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "jobs.db"
            dest = Path(temp) / "status"
            with closing(jobs.connect(path)) as db, db:
                for i, spec in enumerate([{"kind": "litellm-pilot", "size": "paired"}, {"script": "private work"}]):
                    db.execute("INSERT INTO jobs(id,created,spec,usd,price_date,state,approved,sandbox,detail) VALUES(?,?,?,'1','today','completed',?,NULL,?)",
                               (str(i), 500, json.dumps(spec), 501, "private output"))
            readiness.note_quote({"kind": "litellm-pilot"}, {"connected": True}, path)
            readiness.publish(path, dest)
            state = json.loads(dest.read_text())["pilots"]
            self.assertIsNone(state["native"]["lastApproval"])
            self.assertTrue(state["smoke"]["preflight"]["ok"])
            self.assertEqual(state["paired"]["lastCompletedApproval"], 501)
            self.assertIsNone(state["smoke"]["lastCompletedApproval"])
            report = readiness.report(dest)
            self.assertNotIn("private", report + dest.read_text())
            self.assertIn("no completed run on record", report)
            self.assertIn("LiteLLM paired pilot", report)
            self.assertEqual(dest.stat().st_mode & 0o777, 0o640)

    def test_synthesis_uses_independent_evidence_for_launch_question(self):
        turn = {"prompt":"Can this launch?", "replies":{"agy":"Modal ready", "codex":"Cannot submit"}}
        with patch.object(trio_synthesis, "pilot_report", return_value="no approved job"), patch.object(
                trio_synthesis, "lead_response", return_value="Read the review") as lead:
            self.assertEqual(trio_synthesis.generate(turn), "Read the review")
            self.assertEqual(lead.call_args.args[1]["ownerPilotStatus"], "no approved job")
