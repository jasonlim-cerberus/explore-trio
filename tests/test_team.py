import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from trio_linux import empty_editor
import trio_team
from trio_transcripts import room_db

ROOT = Path(__file__).resolve().parents[1]
ASSIGNMENTS = {"claude": "Inspect the hypotheses.", "codex": "Check the implementation.", "agy": "Review the measures."}
STUB = '''#!/usr/bin/python3
import json, os, sys
from pathlib import Path
home = Path.home()
if "--print" in sys.argv:
    payload = json.load(sys.stdin)
    with (home / "lead-calls").open("a") as f: f.write(json.dumps(payload) + "\\n")
    result = json.dumps(%r) if "plan" in payload else "Coordinator reviewed all three reports."
    print(json.dumps({"result":result}))
else:
    name = Path(sys.argv[0]).name
    print({"claude":"❯","codex":"›","agy":">"}[name] + " \\n────\\x1b[A\\r\\x1b[2C", end="", flush=True)
    for line in sys.stdin:
        with (home / (name + ".input")).open("a") as f: f.write(line)
''' % ASSIGNMENTS


class Team(unittest.TestCase):
    def test_dim_suggestions_and_user_drafts(self):
        self.assertTrue(empty_editor("❯ \x1b[2mSuggested next task\x1b[0m", "❯"))
        self.assertTrue(empty_editor("\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything", "›"))
        self.assertFalse(empty_editor("❯ pending draft", "❯"))
        self.assertFalse(empty_editor("❯ \x1b[2mhint\x1b[22mtyped", "❯"))

    def test_validates_snapshot_and_work_orders(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "plan.md").write_text("Public plan")
            (root / "link.md").symlink_to("plan.md")
            self.assertEqual(trio_team.read_plan(root, "plan.md"), "Public plan")
            for source in ("/etc/hosts", "../plan.md", "link.md", ".env"):
                with self.assertRaises(ValueError):
                    trio_team.read_plan(root, source)
            (root / "plan.md").write_text("password=sample")
            with self.assertRaises(ValueError):
                trio_team.read_plan(root, "plan.md")
        for value in ([1, 2, 3], {"codex": "one"}, dict.fromkeys(ASSIGNMENTS, "same")):
            with patch.object(trio_team, "lead_response", return_value=json.dumps(value)), self.assertRaises(ValueError):
                trio_team.assignments("plan", "goal")

    def test_catalog_request_through_three_panes_to_review(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, HOME=d, TMUX_TMPDIR=d,
                                                            PATH=d + ":" + os.environ["PATH"]):
            root = Path(d)
            for name in ASSIGNMENTS:
                (root / name).write_text(STUB)
                (root / name).chmod(0o700)
            (root / "plan.md").write_text("Review this study offline.")
            def tm(*args):
                return subprocess.check_output(["tmux", "-L", "trio", *args], text=True).strip()
            def bridge(messages):
                output = subprocess.check_output([sys.executable, ROOT / "trio_web.py", "--catalog", "shared"],
                    input="".join(json.dumps(m) + "\n" for m in messages), text=True, env=dict(os.environ, PATH=os.defpath))
                return [json.loads(line) for line in output.splitlines()]
            def wait(test):
                for _ in range(150):
                    value = test()
                    if value:
                        return value
                    time.sleep(.08)
                self.fail("Timed out waiting for team round: " + str(trio_team.status("shared")))
            try:
                subprocess.run([ROOT / "trio", "--detach", "-d", d], check=True, capture_output=True)
                tm("rename-session", "shared")
                request = {"id": "a"*32, "type": "coordinate", "path": "plan.md", "goal": "Inspect Phase 1 offline."}
                self.assertEqual(bridge([dict(request, path="../plan.md")])[-1]["type"], "team_error")
                received = bridge([request, request])
                self.assertEqual([m["type"] for m in received].count("team_started"), 2)
                def assigned():
                    state = trio_team.status("shared")
                    self.assertNotEqual(state["state"], "error", state.get("detail"))
                    return state if state["state"] == "assigned" else None
                state = wait(assigned)
                work = root / "team-runs" / "shared" / request["id"]
                self.assertEqual((work / "plan.md").read_text(), (root / "plan.md").read_text())
                with room_db("shared") as db:
                    turn = state["turn"]
                    orders = db.execute("SELECT provider,body FROM transcript_deliveries WHERE turn_id=?", (turn,)).fetchall()
                    self.assertEqual(len(orders), 3)
                    for name, body in orders:
                        self.assertIn(ASSIGNMENTS[name], body)
                        for other in ASSIGNMENTS.keys() - {name}:
                            self.assertNotIn(ASSIGNMENTS[other], body)
                        self.assertIn(ASSIGNMENTS[name], (root / (name + ".input")).read_text())
                        self.assertTrue((work / name).is_dir())
                        # Native reply parsers have their own integration coverage. Provide the
                        # three registered finals, then let the real synthesis worker claim the turn.
                        row = db.execute("INSERT INTO replies(provider,path,native_offset,body) VALUES(?,?,?,?)",
                                         (name, name, 1, "Report from " + name))
                        db.execute("INSERT INTO transcript_finals VALUES(?,?)", (row.lastrowid, turn))
                wait(lambda: trio_team.status("shared")["review"] == "complete")
                calls = [json.loads(s) for s in (root/"lead-calls").read_text().splitlines()]
                self.assertEqual(len(calls), 2)
                self.assertEqual(set(calls[-1]["answers"]), set(ASSIGNMENTS))
                self.assertEqual(bridge([])[0]["team"]["review"], "complete")
            finally:
                subprocess.run(["tmux", "-L", "trio", "kill-server"], capture_output=True)
